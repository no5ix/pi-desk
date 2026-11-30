import assert from "node:assert/strict";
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
  const fetch = loader.indexOf("loadContext(sid, activeLeafId, oldestId)");
  assert.notEqual(capture, -1, "the prepend must record the anchor row");
  assert.notEqual(fetch, -1);
  assert.ok(capture < fetch, "the anchor is the view before the page arrives: recording it after the fetch measures the moved viewport");
  // The distance is kept as the fallback for a window with no rendered rows.
  assert.match(loader, /prevScrollDistanceRef\.current = captureScrollDistance/);
  // Rows the page already holds above the rendered window come first, anchored: a
  // sentinel over loaded rows must reveal them, and when the server has nothing older
  // that is the only answer it has. A fetch-only guard left that row dead over rows the
  // tab was already holding, and scrolling up many times asked for nothing.
  assert.match(loader, /const hidden = hiddenRowsAboveRef\.current;/);
  assert.match(loader, /growVisibleCount\(getNextVisibleCount\(visibleCount\)\);/);
  assert.ok(loader.indexOf("hiddenRowsAboveRef") < loader.indexOf("if (!hasEarlierMessages) return;"),
    "the reveal is checked before the server-has-more guard: the window can be full of rows the reader cannot see");
  // One cursor is asked once, with a cooldown, and a page that made no progress releases
  // it. A fetch that threw, a fetch a concurrent reload made stale, and a fetch whose
  // cursor did not move all leave the cursor where it was; a latch that outlived them
  // was the sentinel that sat in front of the reader and answered every scroll-up with
  // an instant return for the rest of the session.
  assert.match(loader, /asked\?\.token === oldestId/, "a cursor is asked once");
  assert.match(loader, /Date\.now\(\) - asked\.at < OLDER_PAGE_RETRY_MS\) return;/,
    "a cursor that came back with no rows is not hammered for the answer it already got");
  assert.match(loader, /if \(!context\s*\|\| \(context\.messages\.length === 0 && context\.oldestEntryId === oldestId\)\) \{/,
    "a page that did not move the cursor is askable again — by a scroll, the re-check, or a click");
  assert.match(loader, /if \(!options\?\.force && \(row\.bottom <= box\.top \|\| row\.top >= box\.bottom\)\) return;/,
    "the re-check asks only for a sentinel the reader can see, measured off the container");
  assert.match(source, /if \(!entries\[0\]\?\.isIntersecting\) return;\n\s*loadOlderPage\(\);/,
    "the observer is a trigger, not the loader");
  assert.match(source, /window\.setTimeout\(\(\) => loadOlderPage\(\), 80\)/,
    "and the panel re-asks once the prepended rows, their heights and the anchor settled");
});

test("the sentinel is state, so the observer is pointed at the row on screen", () => {
  // A plain ref mount is invisible to an effect whose deps did not move, and a sentinel
  // that opens over already-loaded rows moves no cursor: the observer was never pointed
  // at the element, so a scroll-up crossed a row nothing was watching.
  assert.match(source, /const \[sentinelEl, setSentinelEl\] = useState<HTMLDivElement \| null>\(null\);/);
  assert.match(source, /observer\.observe\(sentinelEl\);/);
  assert.match(source, /\}, \[loadOlderPage, scrollContainerRef, sentinelEl, visibleCount\]\);/,
    "the observer is renewed when the sentinel appears and when the window grows");
  assert.match(source, /\}, \[loadOlderPage, messages\.length, sentinelEl, visibleCount\]\);/,
    "and the re-check runs for a window that grew, not only for a page that landed");
  // The row is a control: a scroll that meets a row which does nothing is the report.
  assert.match(source, /role="button"/);
  assert.match(source, /onClick=\{\(\) => loadOlderPage\(\{ force: true \}\)\}/,
    "the reader can click the sentinel, and a click bypasses the ask-once latch");
  assert.match(css, /\.chat-load-earlier \{[^}]*cursor: pointer;/);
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
