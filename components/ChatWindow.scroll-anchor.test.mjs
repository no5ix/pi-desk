import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const upstreamCss = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const lib = await readFile(new URL("../lib/chat-lazy-load.ts", import.meta.url), "utf8");

function block(open, start = source.indexOf(open)) {
  const end = source.indexOf("\n  }, [", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  return source.slice(start, end);
}

test("an older page is prepended with the row the viewport stands on, recorded first", () => {
  // The load is one function, and it is asked of two triggers: the observer (a
  // crossing into view) and the panel's own re-check after a page lands (a sentinel
  // that stays visible across a prepend is not a crossing, and no callback comes).
  const loader = block("  const loadOlderPage = useCallback((options?: { force?: boolean }) => {");
  const capture = loader.indexOf("captureScrollAnchor(container);");
  const fetch = loader.indexOf("loadContext(sid, activeLeafId, oldestId");
  assert.notEqual(capture, -1, "the prepend must record the anchor row");
  assert.notEqual(fetch, -1);
  assert.ok(capture < fetch, "the anchor is the view before the page arrives: recording it after the fetch measures the moved viewport");
  // The distance is kept as the fallback for a window with no rendered rows.
  assert.match(loader, /prevScrollDistanceRef\.current = captureScrollDistance/);
  // Rows the page already holds above the rendered window come first, anchored: a
  // sentinel over loaded rows must reveal them, and when the server has nothing older
  // that is the only answer it has. A fetch-only guard left that row dead over rows the
  // tab was already holding, and scrolling up many times asked for nothing.
  //
  // The reveal/fetch/latch decision is `planOlderAsk`'s (`lib/history-page-control.ts`), where it
  // is enumerated and tested. What is pinned here is that the row consults it with the state that
  // matters, and that a reveal can never swallow the ask: at the rendered-window cap growing the
  // window changes nothing, and the older page the server would answer must then be fetched, not
  // revealed for ever.
  assert.match(loader, /hiddenRows: hiddenRowsAboveRef\.current/, "rows this tab holds above the window are part of the ask");
  assert.match(loader, /windowCap: MAX_NAVIGATED_LOADED_MESSAGES/, "the ask knows the window's ceiling, so a reveal at the cap falls through to the server page");
  assert.match(loader, /cursor: historyCursor/, "the fetch watermark is part of the ask");
  assert.match(loader, /growVisibleCount\(getNextVisibleCount\(visibleCount\)\);/, "the reveal grows the window, anchored");
  assert.match(loader, /if \(decision\.action === "reveal"\) \{[\s\S]*?return;\n    \}\n    if \(decision\.action !== "fetch"\) return;/,
    "the reveal is decided before the server-has-more guard, and only a reveal that can do something returns early");
  // One cursor is asked once, with a cooldown, and an ask that made no progress is askable again.
  // A fetch that threw, a fetch a concurrent read made stale, an aborted fetch and a page whose
  // cursor did not move all leave the reader where they were; a latch that outlived them was the
  // sentinel that answered every scroll-up with an instant return for the rest of the session.
  assert.match(loader, /latch: olderAskRef\.current/, "the ask carries its latch");
  assert.match(loader, /noProgress: noProgressRef\.current/, "the shared controller receives no-progress history for bounded backoff");
  assert.match(loader, /const settled = olderPageOutcome\(context, oldestId, \{ aborted: controller\.signal\.aborted \}\);/,
    "the settle is named, and its progress decides the latch");
  assert.match(loader, /if \(!settled\.progress\) olderAskRef\.current = \{ token: oldestId, at: Date\.now\(\) \};/,
    "a no-progress page remains retryable after the controller's bounded cooldown");
  assert.match(loader, /if \(!force && \(row\.bottom <= box\.top \|\| row\.top >= box\.bottom\)\) return;/,
    "the re-check asks only for a sentinel the reader can see, measured off the container");
  assert.match(source, /if \(!entries\[0\]\?\.isIntersecting\) return;\n\s*loadOlderPage\(\);/,
    "the observer is a trigger, not the loader");
  assert.match(source, /window\.setTimeout\(\(\) => loadOlderPage\(\), 80\)/,
    "and the panel re-asks once the prepended rows, their heights and the anchor settled");
});

test("the paging right is owned, bounded, and armed by every settle", () => {
  // The report this pins: "for some completed sessions, scrolling up many times never loads
  // earlier content, and switching to another session and back fixes it." The row's busy check
  // was a boolean released only in a `finally` that runs when the request settles, the request
  // was a bare fetch with no deadline, the check sat before the click's bypass, and the sole
  // reset lived in the session-switch block.
  const loader = block("  const loadOlderPage = useCallback((options?: { force?: boolean }) => {");
  assert.match(loader, /loading: lock\.isBusy\(\{ force, now, sessionId: sid \?\? undefined \}\)/,
    "the busy answer is the owner's age, so a reader's click is not shut out by a hold that stopped answering");
  assert.match(loader, /const lease = lock\.begin\(sid, \{ force, now \}\);\n    if \(!lease\) return;[\s\S]*?const \{ owner: token, controller \} = lease;/,
    "the page is claimed for one request; two asks for one cursor never prepend the same page twice");
  assert.match(loader, /const \{ owner: token, controller \} = lease;/, "the lease owns the page's abort controller");
  assert.match(loader, /loadContext\(sid, activeLeafId, oldestId, \{\n\s*signal: controller\.signal,/,
    "the reader's ask hands its own cancellation to the read");
  assert.match(loader, /lock\.finish\(token\);/, "release is by token: a straggler settlement cannot free a right it does not own");
  assert.match(loader, /setOlderSettleSeq\(\(seq\) => seq \+ 1\);/,
    "the settle is an arm: a page that prepended nothing changed no dep of any trigger, so the row met silence");
  // The read behind that ask is bounded in the hook, headers and body.
  const hook = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  const loadContext = hook.slice(hook.indexOf("const loadContext = useCallback"), hook.indexOf("const loadTools = useCallback"));
  assert.match(loadContext, /const res = await fetchWithRetry\(url, \{/, "the page read has a deadline");
  assert.match(loadContext, /await readJsonWithDeadline</, "and the body has one too: headers then silence is the starved-connection case");
  // The switch and the unmount end the page.
  assert.match(source, /historyPageLockRef\.current\?\.invalidate\(\);/,
    "a session switch and an unmount abort the page and drop the right it owned");
  // The other three asks share the right, and every one of them releases it in a `finally`.
  const claims = source.match(/historyPageLockRef\.current\?\.begin\(|lock\?\.begin\(|lock\.begin\(/g) ?? [];
  assert.ok(claims.length >= 4, `the sentinel, the scroll restore, the search jump and the find panel share one paging right (found ${claims.length})`);
  assert.ok(!/loadingOlderRef/.test(source), "the boolean lock is gone: it had no owner, no age, and one reset");
});

test("the sentinel is state, so the observer is pointed at the row on screen", () => {
  // A plain ref mount is invisible to an effect whose deps did not move, and a sentinel
  // that opens over already-loaded rows moves no cursor: the observer was never pointed
  // at the element, so a scroll-up crossed a row nothing was watching.
  assert.match(source, /const \[sentinelEl, setSentinelEl\] = useState<HTMLDivElement \| null>\(null\);/);
  assert.match(source, /observer\.observe\(sentinelEl\);/);
  assert.match(source, /\}, \[loadOlderPage, scrollContainerRef, sentinelEl, visibleCount, olderSettleSeq\]\);/,
    "the observer is renewed when the sentinel appears, when the window grows, and when a page settled");
  assert.match(source, /\}, \[loadOlderPage, messages\.length, sentinelEl, visibleCount, olderSettleSeq\]\);/,
    "and the re-check runs for a settle that changed nothing else — the row that asked is never re-asked otherwise");
  // The row is a control: a scroll that meets a row which does nothing is the report.
  assert.match(source, /role="button"/);
  assert.match(source, /onClick=\{\(\) => loadOlderPage\(\{ force: true \}\)\}/,
    "the reader can click the sentinel, and a click bypasses the ask-once latch");
  assert.match(css, /\.chat-load-earlier \{[^}]*cursor: pointer;/);
});

test("both pagination sentinels have observer and passive-scroll triggers", () => {
  assert.match(source, /observer\.observe\(newerSentinelEl\)/,
    "the newer edge has an IntersectionObserver");
  assert.match(source, /rootMargin: "180px 0px"/,
    "the forward page is prefetched before the reader reaches the exact bottom");
  assert.match(source, /const onScroll = \(\) => \{[\s\S]*?if \(newerSentinelEl\) \{[\s\S]*?void loadNewerPage\(\);/,
    "a missed bottom intersection is recovered by the passive scroll listener");
  assert.match(source, /\}, \[loadOlderPage, loadNewerPage, newerSentinelEl, scrollContainerRef\]\);/,
    "the fallback rebinds when either direction or its sentinel changes");
});

test("the re-attach is a layout effect, and the row beats the saved distance", () => {
  const restore = block("  // After visibleCount increases (more messages prepended), put the viewport");
  assert.match(source, /useLayoutEffect\(\(\) => \{\n    const container = scrollContainerRef\.current;\n    if \(!container\) return;\n    if \(scrollAnchorRef\.current\) \{\n      applyScrollAnchor\(container\);\n      return;\n    \}/,
    "the corrected offset has to be the first one the browser paints, and the row the user is reading outranks a scrollHeight arithmetic");
  assert.match(restore, /restoreScrollTop\(container\.scrollHeight, prevScrollDistanceRef\.current\)/,
    "the distance path stays for a window whose rows are all off-screen");
});

test("content that grows above the anchor is absorbed, and the user's own scroll cancels it", () => {
  // Deferred code highlighting, an image's intrinsic size, a Mermaid render: each
  // grows the content above the anchor after the prepend, so the anchor is
  // re-applied for a window keyed to the content box.
  assert.match(source, /new ResizeObserver\(\(\) => applyScrollAnchor\(container\)\)/);
  assert.match(source, /observer\.observe\(content\)/);
  assert.match(lib, /export const CHAT_SCROLL_ANCHOR_WINDOW_MS = 1500;/,
    "the window is bounded, and sized past the second mark: a 600ms window left 90px of drift on a page whose content grew late");
  assert.match(source, /if \(Date\.now\(\) > anchor\.until\) \{\n      scrollAnchorRef\.current = null;/,
    "the anchor expires on its own, not only when the observer's timer runs");
  const openTag = source.indexOf('className="chat-scroll-container');
  const container = source.slice(openTag, source.indexOf("<div style={{ minWidth: 0, padding:", openTag));
  for (const event of ["onWheel", "onTouchStart", "onKeyDown"]) {
    assert.ok(container.includes(`${event}={cancelScrollAnchor}`), `${event} must drop the anchor: a scroll the user started outranks a restore`);
  }
});

test("the browser's own anchoring is off, so one mechanism owns the position", () => {
  const rule = css.match(/\.chat-scroll-container \{([^}]*)\}/);
  assert.ok(rule, "the chat scroller has no fork rule");
  assert.match(rule[1], /overflow-anchor:\s*none;/,
    "with `auto` the browser anchors the same prepend and the two mechanisms stack");
  // The composer floats over this scrollport, and the live `Waiting for model…` /
  // `Compacting…` line is the transcript's last row: without room at the tail it is painted
  // inside the card's 32px fade and its shadow, which is where the user read it.
  assert.match(rule[1], /padding-bottom:\s*3[0-9]px;/,
    "the transcript's tail clears the composer's fade and shadow, and the padding only exists at the tail");
  assert.ok(!/overflow-anchor/.test(upstreamCss),
    "app/globals.css is upstream-owned: this rule belongs to the fork's stylesheet");
});

test("a session switch drops the previous session's anchor", () => {
  const reset = source.slice(source.indexOf("if (lazyLoadSessionKey !== appliedLazyLoadSessionKey) {"), source.indexOf("const searchMessage = messages["));
  assert.match(reset, /scrollAnchorRef\.current = null;/,
    "a leftover anchor would steer the next session's first paint");
  assert.match(reset, /prevScrollDistanceRef\.current = null;/);
});

test("a leaf advance preserves the viewport anchor while its row remains retained", () => {
  const start = source.indexOf("if (appliedHistoryLeafRef.current === activeLeafId) return;");
  const end = source.indexOf("const searchMessage =", start);
  const effect = source.slice(start, end);
  assert.match(effect, /const anchorEntryId = scrollAnchorRef\.current\?\.entryId;/);
  assert.match(effect, /entryIds\.includes\(anchorEntryId\)/,
    "a live leaf advance must not discard an anchor that is still in the rendered window");
  assert.match(effect, /if \(!anchorStillRetained\) \{\s*prevScrollDistanceRef\.current = null;\s*scrollAnchorRef\.current = null;/,
    "an anchor from a branch no longer represented in the window must still be cleared");
});

test("an app-driven jump owns the viewport, and ends the prepend's anchor", () => {
  // Restoring a saved position, jumping to a search hit, or landing at the tail
  // are the app moving the view on purpose. An anchor still re-attaching would
  // pull the reader back to the older page and fight the jump.
  const restore = block("  useLayoutEffect(() => {\n    const position = pendingScrollRestore;");
  assert.ok(restore.indexOf("scrollAnchorRef.current = null;") < restore.indexOf("scrollToMessage(element, position.anchorOffset)"));
  assert.ok(restore.indexOf("scrollAnchorRef.current = null;") < restore.indexOf('scrollToBottom("instant")'));
  const search = block("  useLayoutEffect(() => {\n    if (!pendingSearchScroll");
  assert.ok(search.indexOf("scrollAnchorRef.current = null;") < search.indexOf("scrollToMessage(element);"));
});

test("newer-page diagnostics pair settlement with the cursor claimed at request start", () => {
  const loader = block("  const loadNewerPage = useCallback(async () => {");
  const start = loader.indexOf('phase: "request-start"');
  const settled = loader.indexOf('phase: "request-settled"');
  assert.notEqual(start, -1);
  assert.notEqual(settled, -1);
  const startBlock = loader.slice(start, loader.indexOf("});", start));
  const settleBlock = loader.slice(settled, loader.indexOf("});", settled));
  assert.match(startBlock, /cursor: askedCursor/);
  assert.match(settleBlock, /cursor: askedCursor/,
    "the forward cursor may change while the read is in flight; diagnostics must retain the request's original cursor");
  assert.doesNotMatch(settleBlock, /cursor: historyAfterCursor/);
});

test("the older sentinel clears a superseded newer-page spinner", () => {
  const start = source.indexOf("const loadOlderPage = useCallback");
  const end = source.indexOf("// IntersectionObserver on the sentinel div", start);
  const loader = source.slice(start, end);
  assert.match(loader, /const \{ owner: token, controller \} = lease;[\s\S]*?setLoadingNewer\(false\);/,
    "a reclaimed older-page lock cannot leave the previous newer request visibly loading");
});

test("search navigation clears stale spinners when it takes the shared request lease", () => {
  const start = source.indexOf("if (!searchTarget || loading) return;");
  const end = source.indexOf("useLayoutEffect(() => {", start);
  const effect = source.slice(start, end);
  assert.match(effect, /searchLease = lock\?\.begin\(searchTarget\.sessionId[\s\S]*?if \(searchLease\) \{\s*setLoadingOlder\(false\);\s*setLoadingNewer\(false\);/,
    "a stale request reclaimed by search navigation must not leave an old pagination spinner visible");
});

test("the find-panel older-page request is abortable and releases only its own paging lock", () => {
  const start = source.indexOf("onLoadEarlier={async () => {");
  assert.notEqual(start, -1, "the find panel owns a distinct manual pagination path");
  const end = source.indexOf("\n        }}\n      />", start);
  assert.notEqual(end, -1, "the find-panel callback has a bounded source block");
  const loader = source.slice(start, end);
  assert.match(loader, /const lease = lock\?\.begin\(session\.id/);
  assert.match(loader, /const \{ owner: token, controller \} = lease;/);
  assert.match(loader, /signal: controller\.signal,/,
    "switching sessions or branches must cancel the find-panel request, not leave it queued");
  assert.match(loader, /setLoadingNewer\(false\);\s*setLoadingOlder\(true\);/,
    "taking the shared lock from a newer request must clear its spinner before showing the older request");
  assert.match(loader, /if \(lock\?\.owner\(\) === token\) \{\s*lock\.finish\(token\);/);
  assert.match(loader, /if \(lock\?\.owner\(\) === token\) \{[\s\S]*?lock\.finish\(token\);[\s\S]*?setLoadingOlder\(false\);[\s\S]*?setOlderSettleSeq/,
    "a stale request cannot clear a newer request's loading state or settle signal");
});

test("composer shrink only bypasses the hold while tail-follow owns the viewport", () => {
  const composerEffect = source.slice(
    source.indexOf("const apply = (next: number) => {"),
    source.indexOf("const releaseDeferredShrink", source.indexOf("const apply = (next: number) => {")),
  );
  const releaseEffect = source.slice(
    source.indexOf("const releaseDeferredShrink"),
    source.indexOf("apply(composer.getBoundingClientRect().height)"),
  );
  const liveAnchorExpiry = /allowTailShrink: tailFollowAttachedRef\.current && !promptAnchorActiveRef\.current && \(!scrollAnchorRef\.current \|\| Date\.now\(\) > scrollAnchorRef\.current\.until\)/;
  assert.match(composerEffect, liveAnchorExpiry);
  assert.match(releaseEffect, liveAnchorExpiry);
});

test("tail resize synchronization preserves an active message anchor", () => {
  const observer = source.slice(
    source.indexOf("Streaming output can resize the transcript"),
    source.indexOf("// Two composers, and each owns its own draft."),
  );
  assert.match(observer, /const anchor = scrollAnchorRef\.current;[\s\S]*?if \(anchor && Date\.now\(\) <= anchor\.until\) \{\s*applyScrollAnchor\(container\);\s*return;\s*\}[\s\S]*?if \(anchor\) scrollAnchorRef\.current = null;/);
  assert.match(observer, /syncScrollToTail\(\)/);
});
