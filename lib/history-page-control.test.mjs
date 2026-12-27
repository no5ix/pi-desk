import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// jiti, like most of this folder's tests: the sources import `./byte-estimate` extensionless, and
// a plain `import()` of a .ts file from ESM resolves strictly, so the pinned file fails to load on
// a normal Node 22/24 terminal with ERR_MODULE_NOT_FOUND.
const jiti = createJiti(import.meta.url);

async function loadSubject() {
  return jiti.import("./history-page-control.ts");
}

// --------------------------------------------------------------------------- the paging right

test("the paging right is owned, and only its owner can release it", async () => {
  const { createOlderPageLock } = await loadSubject();
  const lock = createOlderPageLock(() => 1_000);

  const first = lock.claim("session-a");
  assert.ok(first);
  assert.equal(lock.isBusy(), true);
  // A second ask for the same cursor while the first is in flight would prepend the same page.
  assert.equal(lock.claim("session-a"), null);
  // A settlement that is not the owner (a straggler from a stolen, aborted or superseded read)
  // must not free the right the live request owns.
  const stranger = { sessionId: "session-a", requestId: 99, at: 1_000 };
  assert.equal(lock.release(stranger), false);
  assert.equal(lock.isBusy(), true);
  assert.equal(lock.release(first), true);
  assert.equal(lock.isBusy(), false);
});

test("a request lease owns its abort signal and stale takeover cannot release the new owner", async () => {
  const { createOlderPageLock, OLDER_PAGE_LOCK_STALE_MS } = await loadSubject();
  const lock = createOlderPageLock(() => 1_000);
  const first = lock.begin("session-a", { now: 1_000 });
  assert.ok(first);
  assert.equal(first.signal.aborted, false);
  assert.equal(lock.begin("session-a", { now: 1_500 }), null,
    "a second live request cannot take the same paging right");

  const second = lock.begin("session-a", { now: 1_000 + OLDER_PAGE_LOCK_STALE_MS });
  assert.ok(second);
  assert.equal(first.signal.aborted, true,
    "reclaiming an expired lease aborts its straggler transport");
  assert.equal(second.signal.aborted, false);
  assert.equal(lock.finish(first.owner), false,
    "the straggler cannot release the replacement lease");
  assert.equal(lock.owner(), second.owner);
  assert.equal(lock.finish(second.owner), true);
  assert.equal(lock.isBusy(), false);
});

test("the low-level claim API also aborts the previous lease when it takes ownership", async () => {
  const { createOlderPageLock } = await loadSubject();
  const lock = createOlderPageLock(() => 1_000);
  const lease = lock.begin("session-a");
  assert.ok(lease);
  const replacement = lock.claim("session-b", { now: 1_001 });
  assert.ok(replacement);
  assert.equal(lease.signal.aborted, true);
  assert.equal(lock.finish(lease.owner), false);
  assert.equal(lock.owner(), replacement);
});

test("invalidating a request lease aborts its transport and drops its paging right", async () => {
  const { createOlderPageLock } = await loadSubject();
  const lock = createOlderPageLock(() => 1_000);
  const lease = lock.begin("session-a");
  assert.ok(lease);
  lock.invalidate();
  assert.equal(lease.signal.aborted, true);
  assert.equal(lock.owner(), null);
  assert.equal(lock.isBusy(), false);
});

test("the stale-lock window outlives both fetch attempts and the response-body deadline", async () => {
  const { OLDER_PAGE_LOCK_STALE_MS } = await loadSubject();
  const { PANEL_READ_TIMEOUT_MS } = await jiti.import("./fetch-timeout.ts");
  assert.ok(OLDER_PAGE_LOCK_STALE_MS > PANEL_READ_TIMEOUT_MS * 3,
    "a second sentinel request must not steal the lock while the original fetch retry or body read is still live");
});

test("a reader's click takes the row back from a hold that stopped answering", async () => {
  const { createOlderPageLock, OLDER_PAGE_LOCK_STALE_MS } = await loadSubject();
  let now = 1_000;
  const lock = createOlderPageLock(() => now);
  const first = lock.claim("session-a");
  assert.ok(first);

  // A fresh hold is respected by every caller: a second ask would duplicate the prepend.
  assert.equal(lock.isBusy({ now: now + 500 }), true);
  assert.equal(lock.claim("session-a", { now: now + 500 }), null);

  // A stale request is recoverable by the automatic observer/re-check too; recovery must not
  // depend on a manual click to reclaim the paging right.
  const stale = now + OLDER_PAGE_LOCK_STALE_MS;
  assert.equal(lock.isBusy({ now: stale }), false);
  const taken = lock.claim("session-a", { now: stale });
  assert.ok(taken);
  assert.notEqual(taken, first);
  // The straggler's settlement cannot free the right the click now owns.
  assert.equal(lock.release(first), false);
  assert.equal(lock.release(taken), true);
});

test("a different session can claim the shared lock without waiting for the previous session's timeout", async () => {
  const { createHistoryPageLock } = await loadSubject();
  const lock = createHistoryPageLock(() => 1_000);
  const first = lock.claim("session-a", { now: 1_000 });
  assert.ok(first);
  assert.equal(lock.isBusy({ now: 1_001, sessionId: "session-a" }), true);
  assert.equal(lock.isBusy({ now: 1_001, sessionId: "session-b" }), false);
  const second = lock.claim("session-b", { now: 1_001 });
  assert.ok(second, "a previous session's fresh request cannot block the new session");
  assert.equal(lock.release(first), false, "the previous request cannot release the new session's lock");
  assert.equal(lock.owner(), second);
});

test("invalidate drops the right so a switch never inherits the last conversation's hold", async () => {
  const { createOlderPageLock } = await loadSubject();
  const lock = createOlderPageLock(() => 1_000);
  lock.claim("session-a");
  lock.invalidate();
  assert.equal(lock.isBusy(), false);
  assert.ok(lock.claim("session-b"));
});

// --------------------------------------------------------------------------- what an ask does

test("rows this tab holds above the window are revealed, with a token and a cooldown", async () => {
  const { planOlderAsk, OLDER_PAGE_RETRY_MS } = await loadSubject();
  const base = {
    hiddenRows: 40, visibleCount: 200, hasEarlierMessages: true, cursor: "e100",
    loading: false, now: 5_000, latch: null,
  };
  assert.deepEqual(planOlderAsk(base), { action: "reveal", token: "window:200:40" });

  // The same reveal, twice in a row, is one ask.
  const latched = { ...base, latch: { token: "window:200:40", at: 5_000 } };
  assert.deepEqual(planOlderAsk(latched), { action: "throttled" });
  // …and the cooldown expires. The reveal latch used to record `at` and never compare it, so a
  // reveal that changed nothing was never asked about again, for the rest of the session.
  assert.deepEqual(
    planOlderAsk({ ...base, latch: { token: "window:200:40", at: 5_000 - OLDER_PAGE_RETRY_MS - 1 } }),
    { action: "reveal", token: "window:200:40" },
  );
  // A reader who clicks is not throttled.
  assert.deepEqual(planOlderAsk({ ...latched, force: true }), { action: "reveal", token: "window:200:40" });
});

test("a reveal that cannot reveal falls through to the page the server would answer", async () => {
  const { planOlderAsk } = await loadSubject();
  const { MAX_NAVIGATED_LOADED_MESSAGES } = await jiti.import("./chat-lazy-load.ts");
  // The window is at the navigation cap: growing it returns the same number, React bails out, the
  // rows above never come down. A reveal that returns early here left every ask — scroll and
  // click alike — mutating nothing while an older page sat on the server, unanswered.
  const atCap = {
    hiddenRows: 300, visibleCount: MAX_NAVIGATED_LOADED_MESSAGES,
    hasEarlierMessages: true, cursor: "e100", loading: false, now: 5_000, latch: null,
  };
  assert.deepEqual(planOlderAsk(atCap), { action: "fetch", cursor: "e100" });
  // With no older page to ask for, the honest answer is "done", not a reveal that does nothing.
  assert.deepEqual(
    planOlderAsk({ ...atCap, hasEarlierMessages: false, cursor: null }),
    { action: "done" },
  );
});

test("an ask is answered, throttled, or says there is nothing it can reach", async () => {
  const { planOlderAsk, OLDER_PAGE_RETRY_MS } = await loadSubject();
  const base = {
    hiddenRows: 0, visibleCount: 200, hasEarlierMessages: true, cursor: "e100",
    loading: false, now: 5_000, latch: null,
  };
  assert.deepEqual(planOlderAsk(base), { action: "fetch", cursor: "e100" });
  assert.deepEqual(planOlderAsk({ ...base, loading: true }), { action: "busy" });
  assert.deepEqual(
    planOlderAsk({ ...base, latch: { token: "e100", at: 5_000 - 10 } }),
    { action: "throttled" },
    "one cursor is asked once inside the cooldown",
  );
  assert.deepEqual(
    planOlderAsk({ ...base, latch: { token: "e100", at: 5_000 - OLDER_PAGE_RETRY_MS - 1 } }),
    { action: "fetch", cursor: "e100" },
  );
  assert.deepEqual(planOlderAsk({ ...base, hasEarlierMessages: false }), { action: "done" });
});

test("a row over no watermark is a decision, not a silent return", async () => {
  const { planOlderAsk } = await loadSubject();
  // The state the sliding window writes and the view cache carries: "older exists" with nothing
  // to ask for. It used to be `if (!oldestId) return;` — no request, no spinner, no state change,
  // and the row stayed on screen for the rest of the conversation.
  assert.deepEqual(
    planOlderAsk({
      hiddenRows: 0, visibleCount: 200, hasEarlierMessages: true, cursor: null,
      loading: false, now: 5_000, latch: null,
    }),
    { action: "done" },
  );
});

test("no-progress pages back off but never permanently disable automatic pagination", async () => {
  const { planOlderAsk, OLDER_PAGE_RETRY_MS } = await loadSubject();
  const base = {
    hiddenRows: 0, visibleCount: 200, hasEarlierMessages: true, cursor: "e100",
    loading: false, now: 5_000, latch: { token: "e100", at: 5_000 }, noProgress: 2,
  };
  assert.deepEqual(planOlderAsk(base), { action: "throttled" },
    "a failed page observes the exponential retry cooldown");
  assert.deepEqual(
    planOlderAsk({ ...base, now: base.now + OLDER_PAGE_RETRY_MS * 4 + 1 }),
    { action: "fetch", cursor: "e100" },
    "after backoff, scrolling/re-checking can retry without a manual click",
  );
  assert.deepEqual(
    planOlderAsk({ ...base, noProgress: 99, now: base.now + OLDER_PAGE_RETRY_MS * 8 + 1 }),
    { action: "fetch", cursor: "e100" },
    "the backoff is capped and automatic pagination remains recoverable",
  );
  assert.deepEqual(planOlderAsk({ ...base, force: true }), { action: "fetch", cursor: "e100" });
});

// --------------------------------------------------------------------------- what a page did

test("the newer edge uses the same busy, cursor and retry decision", async () => {
  const { planNewerAsk, historyPageRetryDelay } = await loadSubject();
  const base = {
    hasLaterMessages: true,
    cursor: "e200",
    loading: false,
    now: 10_000,
    retryUntil: 0,
  };
  assert.deepEqual(planNewerAsk(base), { action: "fetch", cursor: "e200" });
  assert.deepEqual(planNewerAsk({ ...base, loading: true }), { action: "busy" });
  assert.deepEqual(planNewerAsk({ ...base, hasLaterMessages: false }), { action: "done" });
  assert.deepEqual(planNewerAsk({ ...base, cursor: null }), { action: "done" });
  assert.deepEqual(planNewerAsk({ ...base, retryUntil: base.now + historyPageRetryDelay(2) }), { action: "throttled" });
  assert.deepEqual(planNewerAsk({ ...base, now: base.now + historyPageRetryDelay(2) }), { action: "fetch", cursor: "e200" });
});

test("only a page that moved the cursor keeps its cursor latched", async () => {
  const { olderPageOutcome } = await loadSubject();
  assert.deepEqual(olderPageOutcome({ messages: [{}], oldestEntryId: "e90" }, "e100"), {
    outcome: "loaded", progress: true,
  });
  assert.deepEqual(olderPageOutcome({ messages: [{}], oldestEntryId: "e100" }, "e100"), {
    outcome: "loaded", progress: false,
  }, "a cursor that keeps returning the same page must not be prepended forever");
  assert.deepEqual(olderPageOutcome({ messages: [], oldestEntryId: "e90" }, "e100"), {
    outcome: "empty-advanced", progress: true,
  }, "a page of non-rendering entries that moved the watermark is cursor-only progress: the next ask is a new cursor");
  assert.deepEqual(olderPageOutcome({ messages: [], oldestEntryId: "e100" }, "e100"), {
    outcome: "empty", progress: false,
  });
  assert.deepEqual(olderPageOutcome(undefined, "e100"), { outcome: "failed", progress: false });
  assert.deepEqual(olderPageOutcome(false, "e100"), { outcome: "stale", progress: false });
  assert.deepEqual(olderPageOutcome({ messages: [{}], oldestEntryId: "e90" }, "e100", { aborted: true }), {
    outcome: "aborted", progress: false,
  }, "an aborted read wrote nothing, so the reader is exactly where they were");
});

// --------------------------------------------------------------------------- the affordance

test("the row is never drawn when no ask can reach anything", async () => {
  const { canRenderOlderSentinel } = await loadSubject();
  assert.equal(canRenderOlderSentinel({ startIndex: 12, hasEarlierMessages: false, cursor: null }), true,
    "rows this tab holds above the window are revealable below the cap");
  assert.equal(canRenderOlderSentinel({ startIndex: 12, hasEarlierMessages: false, cursor: null, atWindowCeiling: true }), false,
    "hidden rows cannot leave an inert sentinel when the render cap prevents revealing them");
  assert.equal(canRenderOlderSentinel({ startIndex: 0, hasEarlierMessages: true, cursor: "e100" }), true);
  assert.equal(canRenderOlderSentinel({ startIndex: 0, hasEarlierMessages: true, cursor: null }), false,
    "\"older exists\" with no watermark is an affordance that answers nothing");
  assert.equal(canRenderOlderSentinel({ startIndex: 0, hasEarlierMessages: false, cursor: "e100" }), false);
});

test("older paging remains available at the loaded-window ceiling", async () => {
  const { planOlderAsk } = await loadSubject();
  const { MAX_NAVIGATED_LOADED_MESSAGES } = await jiti.import("./chat-lazy-load.ts");
  const atCeiling = {
    hiddenRows: 0, visibleCount: MAX_NAVIGATED_LOADED_MESSAGES,
    loadedCount: MAX_NAVIGATED_LOADED_MESSAGES,
    hasEarlierMessages: true, cursor: "e100", loading: false, now: 5_000, latch: null,
  };
  assert.deepEqual(planOlderAsk(atCeiling), { action: "fetch", cursor: "e100" });
  assert.deepEqual(planOlderAsk({ ...atCeiling, force: true }), { action: "fetch", cursor: "e100" });
});

test("a remembered visibleCount at the cap over a fresh tail window still fetches", async () => {
  const { planOlderAsk } = await loadSubject();
  const { MAX_NAVIGATED_LOADED_MESSAGES } = await jiti.import("./chat-lazy-load.ts");
  // The per-session memory restores `visibleCount` at the cap from a previous visit that
  // paged to the bottom of the branch, while the fresh load answers with the tail window
  // only. The loaded window has room for the whole cap, so the ask must fetch: judging
  // the ceiling on the rendered size alone hid the row and left every scroll-up answered
  // by silence until a reload cleared the memory.
  const remembered = {
    hiddenRows: 0, visibleCount: MAX_NAVIGATED_LOADED_MESSAGES, loadedCount: 344,
    hasEarlierMessages: true, cursor: "e100", loading: false, now: 5_000, latch: null,
  };
  assert.deepEqual(planOlderAsk(remembered), { action: "fetch", cursor: "e100" });
  assert.deepEqual(planOlderAsk({ ...remembered, force: true }), { action: "fetch", cursor: "e100" });
  // A full loaded window still pages: the bounded window evicts from its newer edge.
  assert.deepEqual(
    planOlderAsk({ ...remembered, loadedCount: MAX_NAVIGATED_LOADED_MESSAGES }),
    { action: "fetch", cursor: "e100" },
  );
  assert.deepEqual(
    planOlderAsk({ ...remembered, loadedCount: MAX_NAVIGATED_LOADED_MESSAGES - 1 }),
    { action: "fetch", cursor: "e100" },
  );
});

test("a running session's fresh tail merge keeps the head the reader scrolled into", async () => {
  const { planLoadedWindowMerge } = await loadSubject();
  const loaded = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
  // The fresh window is the file's tail and its floor sits inside the loaded window: the
  // reader's older pages survive the settle, the swap begins at the floor.
  assert.deepEqual(planLoadedWindowMerge(loaded, ["r4", "r5", "r6", "r7"]), { keepPrefix: 4 });
  // The loaded window starts where the fresh window starts: nothing above it to keep, and
  // replacing it wholesale is the plain refresh.
  assert.equal(planLoadedWindowMerge(loaded, ["r0", "r1", "r2"]), null);
  // The fresh floor is not in the loaded window - a leaf jump, a navigation, or a branch
  // switch with no demonstrated shared prefix: replace rather than splice unrelated rows.
  assert.equal(planLoadedWindowMerge(loaded, ["x9", "x8"]), null);
  // An empty window on either side is not a merge.
  assert.equal(planLoadedWindowMerge([], ["r4"]), null);
  assert.equal(planLoadedWindowMerge(loaded, []), null);
  // Padded live rows carry no entry id; the floor lookup matches real ids only.
  assert.deepEqual(planLoadedWindowMerge(["", "r1", "", "r3", "r4"], ["r3", "r4"]), { keepPrefix: 3 });
});
test("a branch switch keeps only the shared trunk before the fresh floor", async () => {
  const { planLoadedWindowMerge } = await loadSubject();
  const loaded = ["e_R", "e_T2", "e_U1", "e_A1"];
  const freshBranchTail = ["e_T2", "e_U1"];
  const merge = planLoadedWindowMerge(loaded, freshBranchTail);
  assert.deepEqual(merge, { keepPrefix: 1 });
  assert.deepEqual([...loaded.slice(0, merge.keepPrefix), ...freshBranchTail], ["e_R", "e_T2", "e_U1"]);
});

test("the row remains available at the loaded-window ceiling when older history exists", async () => {
  const { canRenderOlderSentinel } = await loadSubject();
  assert.equal(canRenderOlderSentinel({
    startIndex: 0, hasEarlierMessages: true, cursor: "e100", atWindowCeiling: true,
  }), true, "the opposite edge is evicted so the older page can still land");
  assert.equal(canRenderOlderSentinel({
    startIndex: 8, hasEarlierMessages: true, cursor: "e100", atWindowCeiling: true,
  }), true, "rows this tab holds above the window are still a real answer at the ceiling");
  assert.equal(canRenderOlderSentinel({
    startIndex: 0, hasEarlierMessages: true, cursor: "e100", atWindowCeiling: false,
  }), true, "below the ceiling the row keeps offering the server's page");
});

// --------------------------------------------------------------------------- the live tail vs an older read

// The report this pins: a steered prompt was consumed by the run, and the page showed the
// reply answering it while the user's own row stayed missing until a manual reload. The claim
// puts the row on screen (its slot is `""` until the stream names the entry), and the
// mid-run read — taken before pi wrote the entry at the tool boundary — would tail-swap it
// away. A read behind the live tail must not apply.

test("a full-session read is stale only when it returns the leaf it started on", async () => {
  const { isLaggingLiveBranchRead } = await loadSubject();
  const base = {
    requestBranchToken: "leaf-b",
    currentBranchToken: "leaf-c",
    responseBranchToken: "leaf-b",
    loadedIds: ["a", "b", "c"],
    freshIds: ["a", "b"],
  };
  assert.equal(isLaggingLiveBranchRead(base), true);
  assert.equal(isLaggingLiveBranchRead({ ...base, requestBranchToken: null }), true,
    "the first session read may start before the active branch token has been resolved");
  assert.equal(isLaggingLiveBranchRead({ ...base, requestBranchToken: "leaf-a" }), false,
    "a request that began on another leaf cannot classify a branch switch as a lagging read");
  assert.equal(isLaggingLiveBranchRead({ ...base, freshIds: ["x", "y"] }), false,
    "unrelated branch rows cannot prove a live append");
  assert.equal(isLaggingLiveBranchRead({ ...base, currentBranchToken: "leaf-b" }), false,
    "an unchanged active leaf is not a stale-branch race");
});

test("a lagging read preserves a live suffix beyond a trimmed forward gap", async () => {
  const { isLaggingLiveBranchRead } = await loadSubject();
  const base = {
    requestBranchToken: "leaf-a",
    currentBranchToken: "leaf-b",
    responseBranchToken: "leaf-a",
    loadedIds: ["e351", "e352", "e950", "e1001", "e1002"],
    freshIds: ["e951", "e952", "e1001", "e1002"],
  };
  assert.equal(isLaggingLiveBranchRead({ ...base, hasLaterMessages: true }), true,
    "the current leaf is ahead of the fresh snapshot even though the missing middle lies before the live suffix");
  assert.equal(isLaggingLiveBranchRead({ ...base, hasLaterMessages: false }), false,
    "without a retained forward gap, the overlap alone must not mask a branch change");
});

test("a read behind the live addressed tail is refused", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  assert.equal(liveTailAheadOfRead(["a", "b", "c"], ["a", "b"]), true,
    "the page carries entry c the read never saw: the read predates the injection");
  assert.equal(liveTailAheadOfRead(["a", "b", ""], ["a", "b"]), true,
    "the file has not moved past the page's tail and an unaddressed row rides on top: older read");
});

test("a trimmed window with a live suffix keeps its forward gap during a fresh tail read", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  const loaded = ["e351", "e352", "e950", "e1001", "e1002"];
  const fresh = ["e951", "e952", "e1001", "e1002"];
  assert.equal(liveTailAheadOfRead(loaded, fresh, true), true,
    "the overlapping live suffix proves the same branch while hasLater preserves the missing middle");
  assert.equal(liveTailAheadOfRead(loaded, fresh, false), false,
    "without a forward-gap claim, an ordinary same-tail refresh should apply");
});

test("a fresh tail equal to the live suffix cannot erase an older retained forward gap", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  const loaded = ["e351", "e352", "e950", "e1951", "e2000"];
  const fresh = ["e1951", "e2000"];
  assert.equal(liveTailAheadOfRead(loaded, fresh, true), true,
    "the fresh tail may be shorter than the missing gap, so exact suffix overlap still preserves the cursor");
  assert.equal(liveTailAheadOfRead(loaded, fresh, false), false,
    "without a forward-gap claim, exact suffix overlap alone is not stale");
});

test("one matching live-tail row is enough when the retained window has a forward gap", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  const loaded = ["e351", "e950", "e1001"];
  assert.equal(liveTailAheadOfRead(loaded, ["e1001"], true), true,
    "a short fresh tail must not erase a known forward gap");
  assert.equal(liveTailAheadOfRead(loaded, ["e1001"], false), false,
    "without the gap flag, one ID is not enough branch evidence");
});

test("a read the file moved past is applied: an unaddressed row cannot poison the page's reads", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  assert.equal(liveTailAheadOfRead(["a", "b", ""], ["a", "b", "c"]), false,
    "the fresh window carries the injected entry — applying it lands the row from the file");
  assert.equal(liveTailAheadOfRead(["x", "a", "b"], ["a", "b", "c"]), false,
    "the page is behind: the merge direction the running session always used");
  assert.equal(liveTailAheadOfRead(["old-branch-1", "old-branch-2"], ["new-branch-1", "new-branch-2"]), false,
    "unrelated branch IDs are not evidence that the read predates the live tail");
  assert.equal(liveTailAheadOfRead(["older", "a", "b", "c"], ["a", "b"]), true,
    "a fresh tail that is a contiguous slice of a wider retained window is stale when newer rows follow it");
  assert.equal(liveTailAheadOfRead(["a", "b", "c"], ["x", "a", "b"]), true,
    "a fresh page may begin before the bounded retained window while its newest rows still overlap");
  assert.equal(liveTailAheadOfRead(["a", "b", "x", "c"], ["a", "b"]), true,
    "a contiguous shared tail followed by newer rows is evidence that the read predates those rows");
  assert.equal(liveTailAheadOfRead(["a", "x", "b", "c"], ["a", "b"]), false,
    "a single matching tail row is not enough when the surrounding sequence diverges");
});

test("an equal tail with no unaddressed row is applied, and empty windows are not ahead", async () => {
  const { liveTailAheadOfRead } = await loadSubject();
  assert.equal(liveTailAheadOfRead(["a", "b"], ["a", "b"]), false);
  assert.equal(liveTailAheadOfRead([], ["a"]), false);
  assert.equal(liveTailAheadOfRead(["a"], []), false);
  assert.equal(liveTailAheadOfRead(["", ""], ["a"]), false,
    "no addressed row: the rule answers from the addressed tail only");
});


test("history retry delay is shared, bounded, and exponential", async () => {
  const { historyPageRetryDelay } = await loadSubject();
  assert.equal(historyPageRetryDelay(0), 1200);
  assert.equal(historyPageRetryDelay(1), 2400);
  assert.equal(historyPageRetryDelay(2), 4800);
  assert.equal(historyPageRetryDelay(3), 9600);
  assert.equal(historyPageRetryDelay(20), 9600);
});


test("older and newer asks share the same request gate semantics", async () => {
  const { planHistoryPageRequest, planNewerAsk } = await loadSubject();
  const common = { hasMore: true, cursor: "edge-1", loading: false, now: 1000, retryAfter: 1200 };
  assert.deepEqual(planHistoryPageRequest(common), { action: "throttled" });
  assert.deepEqual(planHistoryPageRequest({ ...common, now: 1200 }), { action: "fetch", cursor: "edge-1" });
  assert.deepEqual(planHistoryPageRequest({ ...common, loading: true, now: 2000 }), { action: "busy" });
  assert.deepEqual(planHistoryPageRequest({ ...common, hasMore: false, now: 2000 }), { action: "done" });
  assert.deepEqual(planNewerAsk({
    hasLaterMessages: true, cursor: "edge-1", loading: false, now: 1000, retryUntil: 1200,
  }), { action: "throttled" });
});

test("a forced older ask bypasses cooldown but never a live request lock", async () => {
  const { planHistoryPageRequest } = await loadSubject();
  const common = { hasMore: true, cursor: "edge-1", loading: false, now: 1000, retryAfter: 5000 };
  assert.deepEqual(planHistoryPageRequest({ ...common, force: true }), { action: "fetch", cursor: "edge-1" });
  assert.deepEqual(planHistoryPageRequest({ ...common, force: true, loading: true }), { action: "busy" });
});


test("older planner never reveals locally while another page request is active", async () => {
  const { planOlderAsk } = await loadSubject();
  assert.deepEqual(planOlderAsk({
    hiddenRows: 20,
    visibleCount: 100,
    loadedCount: 120,
    windowCap: 600,
    hasEarlierMessages: true,
    cursor: "older-edge",
    loading: true,
    now: 1000,
    latch: null,
  }), { action: "busy" });
});
