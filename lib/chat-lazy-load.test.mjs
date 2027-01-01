import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

// jiti, like most of this folder's tests: `chat-lazy-load.ts` imports `./byte-estimate`
// extensionless, and a plain `import()` of the .ts file from ESM resolves strictly, so the whole
// pinned file fails to load on a normal Node 22/24 terminal (`ERR_MODULE_NOT_FOUND`).
const jiti = createJiti(import.meta.url);

async function loadSubject() {
  return jiti.import("./chat-lazy-load.ts");
}

test("shows only the last visible render items", async () => {
  const { getVisibleRenderWindow } = await loadSubject();
  assert.deepEqual(getVisibleRenderWindow(200, 50), { startIndex: 150, hasMore: true });
});

test("shows all render items when the visible count reaches the total", async () => {
  const { getVisibleRenderWindow } = await loadSubject();
  assert.deepEqual(getVisibleRenderWindow(30, 50), { startIndex: 0, hasMore: false });
  assert.deepEqual(getVisibleRenderWindow(50, 50), { startIndex: 0, hasMore: false });
  assert.deepEqual(getVisibleRenderWindow(0, 50), { startIndex: 0, hasMore: false });
});

test("continues paging when render items outnumber source messages", async () => {
  const { getNextVisibleCount, getVisibleRenderWindow } = await loadSubject();
  let visibleCount = 50;

  visibleCount = getNextVisibleCount(visibleCount);
  assert.deepEqual(getVisibleRenderWindow(120, visibleCount), { startIndex: 20, hasMore: true });

  visibleCount = getNextVisibleCount(visibleCount);
  assert.deepEqual(getVisibleRenderWindow(120, visibleCount), { startIndex: 0, hasMore: false });
});

test("restores the viewport after prepending content", async () => {
  const { captureScrollDistance, restoreScrollTop } = await loadSubject();
  const savedDistance = captureScrollDistance(2000, 500);

  assert.equal(savedDistance, 1500);
  assert.equal(restoreScrollTop(2500, savedDistance), 1000);
});

test("restores top and bottom boundary positions", async () => {
  const { captureScrollDistance, restoreScrollTop } = await loadSubject();
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 0)), 1000);
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 2000)), 3000);
});

test("treats only the real message tail as live-follow attached", async () => {
  const {
    CHAT_SCROLL_TAIL_TOLERANCE,
    getLiveFollowAttached,
    isScrollAtTail,
  } = await loadSubject();

  assert.equal(CHAT_SCROLL_TAIL_TOLERANCE, 8);
  assert.deepEqual(
    [392, 391.99, 400].map((scrollTop) => isScrollAtTail(scrollTop, 600, 1000)),
    [true, false, true],
  );
  assert.equal(isScrollAtTail(0, 600, 400), true);

  // Layout growth alone must not detach a view that was already following.
  assert.equal(getLiveFollowAttached(true, 400, 400, 600, 1040), true);
  // Any upward movement outside the strict tail tolerance detaches.
  assert.equal(getLiveFollowAttached(true, 400, 380, 600, 1000), false);
  assert.equal(getLiveFollowAttached(false, 380, 370, 600, 1000), false);
  // A detached view stays detached through downward movement that stops short of
  // the tail: the 96 px reattach window (304 sits 96 px from the bottom of this
  // layout) is gone. Scrolling near the bottom mid-run must never pull the view
  // the last stretch — no desktop jump, no mobile glide.
  assert.equal(getLiveFollowAttached(false, 280, 303, 600, 1000), false);
  assert.equal(getLiveFollowAttached(false, 303, 304, 600, 1000), false);
  // Downward movement re-attaches only when it reaches the tail, including a tail
  // that grew by up to the tail tolerance.
  assert.equal(getLiveFollowAttached(false, 380, 392, 600, 1000), true);
  assert.equal(getLiveFollowAttached(false, 380, 400, 600, 1008), true);
  // A tail grown by one to four rendered lines (24 px each) is past the tolerance:
  // a scroll that lands on the old tail edge stays detached.
  for (const lines of [1, 2, 3, 4]) {
    assert.equal(getLiveFollowAttached(false, 380, 400, 600, 1000 + lines * 24), false);
  }
  assert.equal(getLiveFollowAttached(false, 380, 400, 600, 1120), false);
  // Streaming growth without downward user movement must not reattach.
  assert.equal(getLiveFollowAttached(false, 400, 400, 600, 1096), false);
  assert.equal(getLiveFollowAttached(false, 391, 392, 600, 1000), true);
});

test("shows the scroll-to-latest affordance only when the tail is out of reach", async () => {
  const { shouldShowScrollToLatest } = await loadSubject();

  // A view already at, or within the tail tolerance of, the live edge has
  // nothing to jump to.
  assert.equal(shouldShowScrollToLatest(400, 600, 1000), false);
  assert.equal(shouldShowScrollToLatest(392, 600, 1000), false);
  assert.equal(shouldShowScrollToLatest(391.99, 600, 1000), true);

  // No overflow means there is no tail to return to.
  assert.equal(shouldShowScrollToLatest(0, 600, 600), false);
  assert.equal(shouldShowScrollToLatest(0, 600, 400), false);

  // Scrolled up anywhere above the tolerance shows the button.
  assert.equal(shouldShowScrollToLatest(0, 600, 1000), true);
  assert.equal(shouldShowScrollToLatest(300, 600, 4000), true);
});

test("prompt anchor spacer uses the rendered content end", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  const initial = getPromptAnchorSpacerHeight(400, 700, 600);
  const afterRender = getPromptAnchorSpacerHeight(400, 700, 600);

  assert.equal(initial, 300);
  assert.equal(afterRender, initial);
});

test("prompt anchor spacer includes the viewport deficit for short conversations", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  const targetTop = 168;
  const clientHeight = 579;

  let contentHeight = 411;
  let spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 336);
  assert.equal(contentHeight + spacerHeight - clientHeight, targetTop);

  contentHeight += 24;
  spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 312);
  assert.equal(contentHeight + spacerHeight - clientHeight, targetTop);
});

test("prompt anchor spacer clamps at zero once content can reach the target", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  assert.equal(getPromptAnchorSpacerHeight(100, 750, 600), 0);
  assert.equal(getPromptAnchorSpacerHeight(-20, 200, 600), 0);
});

test("floating composer clearance does not push the sent message above the viewport", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  const targetTop = 400;
  const viewport = 600;
  for (const inset of [90, 148, 220]) {
    for (const contentEnd of [700, 740, 770]) {
      const spacer = getPromptAnchorSpacerHeight(targetTop, contentEnd, viewport, inset);
      const tailScrollTop = contentEnd + spacer + inset - viewport;
      assert.equal(tailScrollTop, targetTop, `composer ${inset}, content ${contentEnd}`);
    }
    const contentEnd = targetTop + viewport - inset + 40;
    assert.equal(getPromptAnchorSpacerHeight(targetTop, contentEnd, viewport, inset), 0);
    assert.equal(contentEnd + inset - viewport, targetTop + 40);
  }
});

test("prompt anchor spacer rounds fractional layout measurements up", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  assert.equal(getPromptAnchorSpacerHeight(400.25, 700, 600), 301);
});

test("streaming content consumes the prompt anchor before advancing the tail", async () => {
  const { getPromptAnchorSpacerHeight } = await loadSubject();
  const targetTop = 400;
  const clientHeight = 600;

  let contentHeight = 700;
  let spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 300);
  assert.equal(contentHeight + spacerHeight - clientHeight, targetTop);

  contentHeight += 120;
  spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 180);
  assert.equal(contentHeight + spacerHeight - clientHeight, targetTop);

  contentHeight += 180;
  spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 0);
  assert.equal(contentHeight - clientHeight, targetTop);

  contentHeight += 40;
  spacerHeight = getPromptAnchorSpacerHeight(targetTop, contentHeight, clientHeight);
  assert.equal(spacerHeight, 0);
  assert.equal(contentHeight - clientHeight, targetTop + 40);
});

test("the scroll anchor is the row the viewport is standing on", async () => {
  const { pickScrollAnchor } = await loadSubject();
  // A prepend pushes every row down, so the row worth remembering is the first
  // one with a visible part — not the first row of the list, which is what the
  // prepend replaced.
  const rows = [
    { entryId: "old1", top: -900, bottom: -400 },
    { entryId: "partial", top: -120, bottom: 2 },
    { entryId: "standing", top: -40, bottom: 62 },
    { entryId: "next", top: 84, bottom: 186 },
  ];
  assert.deepEqual(pickScrollAnchor(rows, 852), { entryId: "standing", top: -40 });
  // Nothing visible at all (a window mid-flight): no anchor, so the caller keeps
  // its fallback.
  assert.equal(pickScrollAnchor([{ entryId: "far", top: 2000, bottom: 2100 }], 852), null);
  assert.equal(pickScrollAnchor([], 852), null);
});

test("the re-attach grows the offset by the prepended height, not the other way", async () => {
  const { scrollTopForAnchor } = await loadSubject();
  // The user is at the top of the window on the row 46px from the edge. A page of
  // 19,315px lands above it, so — with the offset unchanged — the row now sits
  // 19,361px from the edge. Keeping it where it was means scrolling 19,315 deeper.
  // The shipped-once sign (`saved - now`) asked for -19,315, got clamped to 0, and
  // the viewport showed the oldest loaded page: the jump the user reported.
  assert.equal(scrollTopForAnchor(0, 46 + 19315, 46, 22829, 852), 19315);
  // Mid-window, same rule.
  assert.equal(scrollTopForAnchor(5000, 100 + 1200, 100, 30000, 852), 6200);
  // Content arriving after the prepend (a highlighted reply) moves the row again;
  // re-applying adds that delta too.
  assert.equal(scrollTopForAnchor(6200, 100 + 300, 100, 30300, 852), 6500);
  // Clamped: never past the scroller's end, never negative.
  assert.equal(scrollTopForAnchor(0, 100, 100, 700, 852), 0);
  assert.equal(scrollTopForAnchor(20000, 100, 100, 20852, 852), 20000);
});

test("the loaded-history cap is a window, not the end of the reader's reach", async () => {
  const { MAX_LOADED_MESSAGES, hasEarlierAfterPrepend } = await loadSubject();
  // The rendered window follows the loaded count, so the cap is what the tab
  // keeps: rows, their DOM, their highlighted code.
  assert.equal(MAX_LOADED_MESSAGES, 600);
  assert.equal(hasEarlierAfterPrepend(50, true), true);
  // Phase 6 changed this assertion: the cap used to silence the sentinel, which
  // left a 600-row page as the whole transcript. The window slides now, so the
  // sentinel follows the server.
  assert.equal(hasEarlierAfterPrepend(MAX_LOADED_MESSAGES, true), true);
  assert.equal(hasEarlierAfterPrepend(MAX_LOADED_MESSAGES + 500, true), true);
  assert.equal(hasEarlierAfterPrepend(50, false), false, "the server's no stays a no");
});

// ── Phase 6: the loaded window is a window, not everything the session grew ──

test("the loaded cap follows the rendered window, with a floor and a navigation bound", async () => {
  const {
    loadedWindowCap,
    LOADED_WINDOW_SLACK,
    MAX_LOADED_MESSAGES,
    MAX_NAVIGATED_LOADED_MESSAGES,
  } = await loadSubject();

  // The floor: a page that renders 50 rows still keeps the 600 it agreed to.
  assert.equal(loadedWindowCap(50), MAX_LOADED_MESSAGES);
  // Past the floor, the cap is the window plus slack, so eviction can never
  // reach a row the reader is standing on.
  assert.equal(loadedWindowCap(600), 600 + LOADED_WINDOW_SLACK);
  assert.equal(loadedWindowCap(600, 600, MAX_NAVIGATED_LOADED_MESSAGES), 720);
  // A navigation may load far more than a page, and it stays bounded.
  assert.equal(loadedWindowCap(2400), MAX_NAVIGATED_LOADED_MESSAGES);
  assert.equal(loadedWindowCap(100_000), MAX_NAVIGATED_LOADED_MESSAGES,
    "a runaway window request cannot lift the cap past the navigation bound");
  assert.equal(loadedWindowCap(0), MAX_LOADED_MESSAGES);
});

test("eviction takes the head, keeps the tail, and moves the history cursor", async () => {
  const { trimLoadedWindow, loadedWindowCap } = await loadSubject();
  const rows = Array.from({ length: 700 }, (_unused, index) => ({ index }));
  const ids = rows.map((_row, index) => `entry-${index}`);

  const trimmed = trimLoadedWindow(rows, ids, { visibleCount: 50 });
  const cap = loadedWindowCap(50);
  assert.equal(trimmed.evicted, 700 - cap);
  assert.equal(trimmed.messages.length, cap);
  assert.equal(trimmed.messages[trimmed.messages.length - 1].index, 699, "the newest row stays");
  assert.equal(trimmed.messages[0].index, 700 - cap, "what goes is the oldest, and only that");
  assert.equal(trimmed.oldestEntryId, "entry-0",
    "the cursor is the fetch watermark: eviction of the head does not move it back");
  assert.equal(trimmed.entryIds.length, trimmed.messages.length, "entryIds stay parallel to messages");
  assert.equal(trimmed.entryIds[0], `entry-${700 - cap}`);
});

test("a window that fits is returned untouched, so nothing churns", async () => {
  const { trimLoadedWindow } = await loadSubject();
  const rows = Array.from({ length: 120 }, (_unused, index) => index);
  const ids = rows.map((row) => `entry-${row}`);
  const trimmed = trimLoadedWindow(rows, ids, { visibleCount: 50 });
  assert.equal(trimmed.evicted, 0);
  assert.deepEqual(trimmed.messages, rows);
  assert.equal(trimmed.oldestEntryId, "entry-0");
});

test("a row the reader navigated to is protected, and eviction stops in front of it", async () => {
  const { trimLoadedWindow, loadedWindowCap } = await loadSubject();
  const rows = Array.from({ length: 700 }, (_unused, index) => ({ index }));
  const ids = rows.map((_row, index) => `entry-${index}`);
  const cap = loadedWindowCap(50);

  // The search target sits 10 rows from the head — inside the eviction range.
  const trimmed = trimLoadedWindow(rows, ids, {
    visibleCount: 50,
    keepEntryIds: ["entry-10"],
  });
  assert.equal(trimmed.evicted, 10, "the window shrinks past its cap before it eats a protected row");
  assert.equal(trimmed.messages[0].index, 10);
  assert.ok(trimmed.messages.length > cap, "the page keeps more than the cap while a target is protected");
  assert.ok(trimmed.messages.some((row) => row.index === 10), "the row the reader asked for is on the page");

  // A protected row at the newest end costs nothing.
  const tail = trimLoadedWindow(rows, ids, { visibleCount: 50, keepEntryIds: ["entry-699"] });
  assert.equal(tail.evicted, 700 - cap);
});

test("an idle-less paging session slides the window without gaps, duplicates or a lost anchor", async () => {
  const { trimLoadedWindow, loadedWindowCap } = await loadSubject();
  const cap = loadedWindowCap(50);

  // Start at the tail of a 3000-entry session and page earlier 40 times.
  let ids = Array.from({ length: 600 }, (_unused, index) => `entry-${2400 + index}`);
  let messages = ids.map((id) => ({ id }));
  let cursor = ids[0];
  const anchor = "entry-2500";
  let oldestSeen = Number.POSITIVE_INFINITY;

  for (let round = 0; round < 40; round += 1) {
    // The app asks the server for the page before its *cursor*, not before the
    // oldest row it happens to be holding: eviction must not make it re-fetch.
    const page = Array.from({ length: 50 }, (_unused, index) => `entry-${Number(cursor.slice(6)) - 50 + index}`);
    messages = [...page.map((id) => ({ id })), ...messages];
    ids = [...page, ...ids];

    const trimmed = trimLoadedWindow(messages, ids, { visibleCount: 50, keepEntryIds: [anchor] });
    messages = trimmed.messages;
    ids = trimmed.entryIds;
    cursor = trimmed.oldestEntryId;
    assert.equal(ids.length, messages.length);
    assert.ok(messages.length <= cap + 60, `the window stays bounded: ${messages.length}`);

    // No gaps: consecutive rows are consecutive entries.
    for (let index = 1; index < ids.length; index += 1) {
      assert.equal(Number(ids[index].slice(6)), Number(ids[index - 1].slice(6)) + 1,
        `row ${index} is not the neighbour of row ${index - 1}`);
    }
    assert.equal(new Set(ids).size, ids.length, "no row appears twice");
    assert.ok(ids.includes(anchor), "the search target survives the whole walk");
    oldestSeen = Math.min(oldestSeen, Number(cursor.slice(6)));
  }

  // The cursor moved earlier every round, past the protected anchor, which is
  // the point of a cursor that is a fetch watermark and not the kept head: a
  // cursor pinned to the kept rows would re-request the same page forever.
  assert.ok(oldestSeen <= 2400 - 40 * 50, `the cursor reached ${oldestSeen}`);
  assert.ok(Number(ids[ids.length - 1].slice(6)) >= 2999, "the newest rows never left");
});

test("the earlier-messages sentinel follows the server, because the window slides", async () => {
  const { hasEarlierAfterPrepend, MAX_LOADED_MESSAGES } = await loadSubject();
  assert.equal(hasEarlierAfterPrepend(50, true), true);
  assert.equal(hasEarlierAfterPrepend(MAX_LOADED_MESSAGES, true), true,
    "the cap used to silence the sentinel; a sliding window can always page on");
  assert.equal(hasEarlierAfterPrepend(MAX_LOADED_MESSAGES + 500, true), true);
  assert.equal(hasEarlierAfterPrepend(50, false), false, "the server's no stays a no");
});

// ---------------------------------------------------------------- the payload budget

/** A message of `bytes` of text, in the shape the app renders. */
function textMessage(label, bytes) {
  return { role: "assistant", content: [{ type: "text", text: `${label}:` + "x".repeat(bytes) }] };
}

/** A message carrying a base64 screenshot of `bytes`. */
function imageMessage(label, bytes) {
  return {
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(bytes) } }],
    id: label,
  };
}

test("the payload estimator counts the strings the page holds", async () => {
  const { estimateMessageBytes } = await loadSubject();
  const text = estimateMessageBytes(textMessage("t", 5000));
  assert.ok(text >= 5000 && text < 5200, `5 KB of text estimated as ${text}`);
  const image = estimateMessageBytes(imageMessage("i", 900_000));
  assert.ok(image >= 900_000, `a 900 KB screenshot estimated as ${image}: the base64 must count whole`);
  // The shapes the app renders, not only the ones the fixtures use.
  assert.ok(estimateMessageBytes({ role: "toolResult", content: [{ type: "text", text: "y".repeat(1000) }], details: { x: 1 } }) >= 1000);
  assert.ok(estimateMessageBytes(null) >= 0);
  assert.ok(estimateMessageBytes("plain string") >= 12);
});

test("the estimator is bounded in the work it does, so streaming cannot stutter", async () => {
  const { estimateMessageBytes, PAYLOAD_ESTIMATE_NODE_BUDGET } = await loadSubject();
  // A tool call whose arguments are a deep array of small objects: the walk stops at the
  // node budget, so a five-megabyte streamed argument object does not cost a walk of every
  // byte on every streamed event.
  const deep = { role: "assistant", content: [{ type: "toolCall", toolName: "write", input: { items: Array.from({ length: 5000 }, (_unused, i) => ({ i, text: "z".repeat(40) })) } }] };
  const bounded = estimateMessageBytes(deep);
  const whole = JSON.stringify(deep).length;
  assert.ok(bounded > 0, "the estimator answers something");
  assert.ok(bounded < whole, `walked ${bounded} of a ${whole}-byte structure: the node budget (${PAYLOAD_ESTIMATE_NODE_BUDGET}) is real`);
  // A big string is one node: counted whole, and cheap.
  const oneString = estimateMessageBytes(textMessage("s", 4_000_000));
  assert.ok(oneString >= 4_000_000, "a big string is not truncated by the node budget");
});

test("the estimator never walks a message twice", async () => {
  const { createPayloadEstimator } = await loadSubject();
  const estimate = createPayloadEstimator();
  const first = textMessage("a", 1000);
  const a = estimate(first);
  const b = estimate(first);
  assert.equal(a, b, "the same object answers the same number");
  const second = textMessage("a", 1000);
  assert.equal(estimate(second), a, "an equal object answers the same number");
  const grown = { ...first, content: [{ type: "text", text: "x".repeat(2000) }] };
  assert.ok(estimate(grown) > a, "a new object version is re-measured: the cache is by identity, not by label");
});

test("the byte budget is the count cap's p90, not a rule that never fires", async () => {
  const { LOADED_WINDOW_MAX_BYTES, LOADED_WINDOW_NAVIGATED_MAX_BYTES } = await loadSubject();
  // Measured over 604 real session files: the newest-600 window is 1.5 MB at the median,
  // 4.7 MB at p90, 21 MB at p99. A budget at the p90 with room leaves the ordinary
  // sessions alone and clips the image-heavy tail; 20 MB would fire on 3 files in 604.
  assert.ok(LOADED_WINDOW_MAX_BYTES >= 4 * 1024 * 1024, `${LOADED_WINDOW_MAX_BYTES} would evict the median session's window`);
  assert.ok(LOADED_WINDOW_MAX_BYTES <= 8 * 1024 * 1024, `${LOADED_WINDOW_MAX_BYTES} never binds: 3 of 604 files exceed 20 MB`);
  assert.ok(LOADED_WINDOW_NAVIGATED_MAX_BYTES > LOADED_WINDOW_MAX_BYTES,
    "a search jump whose rows were evicted on arrival would fetch the same page forever");
});

test("a 588-message session of screenshots is bounded in bytes, under the row cap", async () => {
  const { trimLoadedWindowByBytes, loadedWindowByteCap } = await loadSubject();
  // The case the row count cannot see: under 600 rows, so the count policy never fires.
  const rows = Array.from({ length: 588 }, (_unused, i) => imageMessage(`s${i}`, 40_000));
  const ids = rows.map((_row, i) => `entry-${i}`);
  assert.ok(rows.length < 600, "under the row cap: this is exactly what the count rule misses");
  const trimmed = trimLoadedWindowByBytes(rows, ids, estimateMessageBytesOf, {
    visibleCount: 50,
    bytes: loadedWindowByteCap(false),
  });
  assert.ok(trimmed.evicted > 0, "23 MB of screenshots in a sub-cap window evicts nothing? the byte budget is dead");
  const floor = 50 + 120;
  if (trimmed.bytes > loadedWindowByteCap(false)) {
    // The row floor won: 170 rows of 40 KB cannot be evicted further without emptying the
    // page the reader is looking at, and the budget reports itself over rather than lying.
    assert.equal(trimmed.messages.length, floor, `over budget with ${trimmed.messages.length} rows: the floor is ${floor}`);
    assert.equal(trimmed.over, true, "it says it is over budget instead of pretending it fits");
  } else {
    assert.equal(trimmed.over, false);
  }
  const keptIds = trimmed.entryIds;
  assert.ok(keptIds.includes(ids[ids.length - 1]), "the newest row is kept");
  assert.ok(keptIds.length >= 50 + 120, "the rendered window plus slack survives, however heavy those rows are");
});

function estimateMessageBytesOf(message) {
  return message.__bytes ?? message.content.reduce((sum, block) => sum + (block.type === "image" ? (block.source?.data?.length ?? 0) : (block.text?.length ?? 0)), 0);
}

test("the byte trim never evicts the page the reader is looking at", async () => {
  const { trimLoadedWindowByBytes, LOADED_WINDOW_SLACK } = await loadSubject();
  const rows = Array.from({ length: 120 }, (_unused, i) => imageMessage(`h${i}`, 400_000));
  const ids = rows.map((_row, i) => `entry-${i}`);
  const trimmed = trimLoadedWindowByBytes(rows, ids, () => 400_000, {
    visibleCount: 120,
    bytes: 1024 * 1024,
    slack: LOADED_WINDOW_SLACK,
  });
  assert.equal(trimmed.messages.length, 120, "120 visible rows of 400 KB cannot be evicted to fit a budget");
  assert.equal(trimmed.evicted, 0);
  assert.equal(trimmed.over, true, "it says it is over budget rather than pretending otherwise");
});

test("the byte trim stops in front of a protected row", async () => {
  const { trimLoadedWindowByBytes } = await loadSubject();
  const rows = Array.from({ length: 60 }, (_unused, i) => imageMessage(`p${i}`, 200_000));
  const ids = rows.map((_row, i) => `entry-${i}`);
  const anchor = ids[4];
  const trimmed = trimLoadedWindowByBytes(rows, ids, () => 200_000, {
    visibleCount: 20,
    bytes: 2_000_000,
    slack: 4,
    keepEntryIds: [anchor],
  });
  assert.ok(trimmed.entryIds.includes(anchor), "the row a navigation is standing on survives the byte budget");
  assert.equal(trimmed.entryIds[0], anchor, "the protected row is the stop line: nothing behind it is evicted");
});

test("the byte trim keeps the newest rows and moves the fetch watermark", async () => {
  const { trimLoadedWindowByBytes } = await loadSubject();
  const rows = Array.from({ length: 40 }, (_unused, i) => textMessage(`n${i}`, 50_000));
  const ids = rows.map((_row, i) => `entry-${i}`);
  const trimmed = trimLoadedWindowByBytes(rows, ids, () => 50_000, { visibleCount: 5, bytes: 400_000, slack: 2 });
  assert.ok(trimmed.evicted > 0);
  assert.equal(trimmed.entryIds[trimmed.entryIds.length - 1], ids[ids.length - 1], "the newest row, the streaming tail, is not the eviction's target");
  assert.equal(trimmed.oldestEntryId, ids[0], "the cursor is the oldest row this page asked for, not the kept head");
});

test("an ordinary window under the byte budget is not touched", async () => {
  const { trimLoadedWindowByBytes, loadedWindowByteCap } = await loadSubject();
  // 300 rows of ordinary text: 1.5 MB is the measured median of a 600-row window, and a
  // rule that evicted that would be a rule that evicts every conversation.
  const rows = Array.from({ length: 300 }, (_unused, i) => textMessage(`o${i}`, 5_000));
  const ids = rows.map((_row, i) => `entry-${i}`);
  const trimmed = trimLoadedWindowByBytes(rows, ids, estimateMessageBytesOf, {
    visibleCount: 50,
    bytes: loadedWindowByteCap(false),
  });
  assert.equal(trimmed.evicted, 0);
  assert.equal(trimmed.messages.length, 300);
});

test("a navigation gets the wider budget, so search jumps are not evicted on arrival", async () => {
  const { trimLoadedWindowByBytes, loadedWindowByteCap, LOADED_WINDOW_NAVIGATED_MAX_BYTES } = await loadSubject();
  const rows = Array.from({ length: 200 }, (_unused, i) => imageMessage(`j${i}`, 60_000)); // 12 MB
  const ids = rows.map((_row, i) => `entry-${i}`);
  const steady = trimLoadedWindowByBytes(rows, ids, () => 60_000, { visibleCount: 20, bytes: loadedWindowByteCap(false), slack: 4 });
  const jumped = trimLoadedWindowByBytes(rows, ids, () => 60_000, {
    visibleCount: 20,
    bytes: loadedWindowByteCap(true),
    slack: 4,
    keepEntryIds: [ids[30]],
  });
  assert.ok(steady.evicted > jumped.evicted, `steady ${steady.evicted} vs navigated ${jumped.evicted}: the jump's rows must survive the jump`);
  assert.ok(jumped.bytes <= LOADED_WINDOW_NAVIGATED_MAX_BYTES);
});

test("the estimator on the live path costs the window, not the walk", async () => {
  const { createPayloadEstimator, trimLoadedWindowByBytes, loadedWindowByteCap } = await loadSubject();
  const estimate = createPayloadEstimator();
  // A window as the streaming path sees it: 599 stable rows and one row whose identity
  // changes per event. Measured as wall time so a quadratic estimator is not mergeable.
  const stable = Array.from({ length: 599 }, (_unused, i) => textMessage(`w${i}`, 3_000));
  const ids = stable.map((_row, i) => `entry-${i}`);
  const started = performance.now();
  for (let event = 0; event < 400; event += 1) {
    const tail = textMessage(`tail${event}`, 3_000 + event);
    const window = trimLoadedWindowByBytes([...stable, tail], [...ids, `entry-tail`], estimate, {
      visibleCount: 50,
      bytes: loadedWindowByteCap(false),
    });
    assert.equal(window.messages.length, 600);
  }
  const perEvent = (performance.now() - started) / 400;
  console.log(`  · window payload measured in ${perEvent.toFixed(3)} ms per streamed event`);
  assert.ok(perEvent < 2, `${perEvent.toFixed(2)} ms per event is a stuttering composer`);
});


test("payload estimation stops walking wide arrays at its node budget", async () => {
  const { estimateMessageBytes, PAYLOAD_ESTIMATE_NODE_BUDGET } = await loadSubject();
  let reads = 0;
  const values = new Proxy(Array.from({ length: 10_000 }, (_, index) => `value-${index}`), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const estimated = estimateMessageBytes({ content: values });
  assert.ok(estimated > 50_000, "the unread tail is estimated from the sampled average instead of disappearing from the byte budget");
  assert.ok(reads <= PAYLOAD_ESTIMATE_NODE_BUDGET,
    `the estimator read ${reads} array entries despite a ${PAYLOAD_ESTIMATE_NODE_BUDGET}-node budget`);
});

test("payload byte estimates account for Unicode rather than UTF-16 character counts", async () => {
  const { estimateMessageBytes } = await loadSubject();
  const ascii = estimateMessageBytes({ text: "abcd" });
  const cjk = estimateMessageBytes({ text: "你好" });
  const emoji = estimateMessageBytes({ text: "😀" });
  assert.ok(cjk > ascii - 1, "CJK strings are charged for their wider in-memory representation");
  assert.ok(emoji >= cjk, "supplementary Unicode characters are not counted as one byte each");
  const longAscii = estimateMessageBytes({ text: "x".repeat(5_000) });
  const longCjkTail = estimateMessageBytes({ text: "x".repeat(4_999) + "字" });
  assert.ok(longAscii >= 5_000 && longAscii < 10_000, "long ASCII text keeps the one-byte estimate");
  assert.ok(longCjkTail >= 10_000, "a wide character in the tail sample makes the full string wide");
});

// --------------------------------------------------------------------------- the paging loop
//
// The reported failure: "I scroll up many times and the earliest 20-50 turns with their
// thinking blocks and tool calls, and the first prompt, never load; it jitters and nothing
// arrives. Switching to another session and back shows them." Measured on the real session
// (`01a223ed-089f-75ba-8b7f-1721a27b49c7`, 1266 entries, 4.1 MB): `?wholeTurns=1` pages of
// tail=50 turns come back 347 / 411 / 311 / 192 rows wide, so a page is between half the
// 600-row cap and larger than it. The retention policy evicts from the head, and after a
// prepend the head is the page that just arrived.

/** The ids of the `size` rows strictly before `cursor` — what `?before=` answers. */
function pageBefore(cursor, size) {
  const stop = Number(cursor.slice(1));
  const from = Math.max(0, stop - size);
  return Array.from({ length: stop - from }, (_unused, index) => `e${from + index}`);
}

const row = (id) => ({ id, text: `row ${id}` });

test("the count trim publishes the oldest row that survived, and keeps the watermark apart", async () => {
  const { trimLoadedWindow, loadedWindowCap, oldestRetainedEntryId } = await loadSubject();
  const ids = Array.from({ length: 700 }, (_unused, index) => `e${index}`);
  const trimmed = trimLoadedWindow(ids.map(row), ids, { visibleCount: 50 });
  const cap = loadedWindowCap(50);
  assert.equal(trimmed.oldestEntryId, "e0", "the watermark is still the oldest row ever fetched");
  assert.equal(trimmed.keptOldestEntryId, `e${700 - cap}`, "the published cursor is the kept head");
  assert.equal(trimmed.keptOldestEntryId, trimmed.entryIds[0], "and it is a row the window holds");
  assert.equal(oldestRetainedEntryId(trimmed.entryIds), trimmed.keptOldestEntryId);
  assert.equal(oldestRetainedEntryId(["", "", "e9"]), "e9",
    "the live-append path pads entryIds with empty slots; a published cursor must skip them");
  assert.equal(oldestRetainedEntryId(["", ""]), null, "no real row, no cursor");
});

test("the byte trim publishes the oldest row that survived too", async () => {
  const { trimLoadedWindowByBytes, loadedWindowByteCap, oldestRetainedEntryId, estimateMessageBytes } = await loadSubject();
  const ids = Array.from({ length: 300 }, (_unused, index) => `e${index}`);
  const rows = ids.map((id) => row(id) && { id, text: "x".repeat(40_000) });
  const trimmed = trimLoadedWindowByBytes(rows, ids, estimateMessageBytes, {
    visibleCount: 20,
    bytes: loadedWindowByteCap(false),
    slack: 0,
  });
  assert.ok(trimmed.evicted > 0, "the budget bites on a heavy window");
  assert.equal(trimmed.oldestEntryId, "e0", "the watermark does not move");
  assert.equal(trimmed.keptOldestEntryId, trimmed.entryIds[0]);
  assert.equal(trimmed.keptOldestEntryId, oldestRetainedEntryId(trimmed.entryIds));
});

test("the page the reader scrolled up for is rendered, and the whole history arrives", async () => {
  const { trimLoadedWindow, trimLoadedWindowByBytes, loadedWindowCap, loadedWindowByteCap, oldestRetainedEntryId, estimateMessageBytes, landedRowsToRender, getNextVisibleCount, VISIBLE_PAGE_SIZE } = await loadSubject();
  // The measured shape of the reported session, oldest → newest.
  const PAGES = [411, 311, 192, 0];
  const firstPrompt = "e0";
  let window = pageBefore("e1261", 347);
  let visibleCount = VISIBLE_PAGE_SIZE;
  let cursor = window[0];
  let asks = 0;

  for (const pageSize of PAGES) {
    // Reveal what the tab holds until the rendered window covers it, as the sentinel's
    // reveal rule does.
    while (window.length - visibleCount > 0) visibleCount = getNextVisibleCount(visibleCount);
    assert.ok(window.length <= loadedWindowCap(visibleCount), "revealing cannot outrun the cap");
    asks += 1;
    const page = pageBefore(cursor, pageSize);
    if (pageSize > 0) assert.ok(page.length > 0, `a page of ${pageSize} rows must arrive`);
    // The prepend, with the window grown in the same commit (`onLanded` + `landedRowsToRender`).
    const messages = [...page, ...window];
    const pageBytes = page.reduce((sum, id) => sum + estimateMessageBytes(row(id)), 0);
    if (page.length > 0) {
      visibleCount = Math.min(2_400, visibleCount + landedRowsToRender(page.length, pageBytes));
    }
    const countPass = trimLoadedWindow(messages.map(row), messages, { visibleCount });
    const bytePass = trimLoadedWindowByBytes(countPass.messages, countPass.entryIds, estimateMessageBytes, {
      visibleCount,
      bytes: loadedWindowByteCap(false),
    });
    window = bytePass.entryIds;
    cursor = oldestRetainedEntryId(bytePass.entryIds) ?? cursor;
  }

  assert.ok(window.includes(firstPrompt),
    "the first prompt is on the page: a page the reader fetched is not evicted by the trim that runs on the prepend");
  assert.ok(asks <= PAGES.length, "the reader reaches the top in one ask per page, not in a jitter loop");
  // Contiguous, no duplicates, newest end intact.
  const numbers = window.map((id) => Number(id.slice(1)));
  for (let index = 1; index < numbers.length; index += 1) assert.equal(numbers[index], numbers[index - 1] + 1, "no row skipped");
  assert.equal(new Set(window).size, window.length, "no row twice");
  assert.equal(numbers[numbers.length - 1], 1260, "the newest row never left");
});

test("a page whose payload is over the window's byte budget renders only the rows that fit", async () => {
  const { landedRowsToRender, LOADED_WINDOW_MAX_BYTES, VISIBLE_PAGE_SIZE } = await loadSubject();
  assert.equal(landedRowsToRender(411, 3_000_000), 411, "an ordinary page is rendered whole");
  assert.equal(landedRowsToRender(411, 0), 411, "a page the estimator saw nothing of is rendered whole");
  assert.equal(landedRowsToRender(0, 5_000_000), 0, "no rows, no growth");
  const heavy = 10 * LOADED_WINDOW_MAX_BYTES;
  const take = landedRowsToRender(400, heavy);
  assert.ok(take < 400, "a 60 MB page is not rendered whole: the byte trim's floor is the rendered window, so rendering all of it silences the budget");
  assert.equal(take, VISIBLE_PAGE_SIZE,
    "the floor: the reader gets a page of the rows they asked for, and the byte trim keeps its bite (it evicts once the list is that window plus slack)");
  assert.equal(landedRowsToRender(400, 2 * LOADED_WINDOW_MAX_BYTES), 200,
    "when the budget allows more than a page, the growth is the rows that fit");
  assert.ok(landedRowsToRender(20, 100 * LOADED_WINDOW_MAX_BYTES) <= 20, "never more than the page itself");
});

test("on a full window the published cursor reaches the rows the trim dropped; the watermark does not", async () => {
  const { trimLoadedWindow, oldestRetainedEntryId, loadedWindowCap } = await loadSubject();
  const cap = loadedWindowCap(50);
  const pageSize = 300;
  const start = 3_000;
  const run = (publishKeptHead) => {
    let window = Array.from({ length: cap }, (_unused, index) => `e${start - cap + index}`);
    let cursor = window[0];
    const fetched = new Set();
    for (let round = 0; round < 3; round += 1) {
      const asked = cursor;
      const page = pageBefore(asked, pageSize);
      page.forEach((id) => fetched.add(id));
      const messages = [...page, ...window];
      const trimmed = trimLoadedWindow(messages.map(row), messages, { visibleCount: 50 });
      window = trimmed.entryIds;
      cursor = publishKeptHead
        ? oldestRetainedEntryId(trimmed.entryIds)
        : trimmed.oldestEntryId;
    }
    return { window, fetched, cursor };
  };

  const watermark = run(false);
  const retained = run(true);

  assert.equal(retained.cursor, retained.window[0],
    "the published cursor names a row on the page, so `?before=` starts exactly at the dropped span");
  // What the reader can never reach again: the rows strictly between the published cursor and
  // the kept head. `?before=cursor` answers the ancestors of the cursor, so a cursor older than
  // the head leaves that span below the window and above the walk — fetched once, evicted, and
  // never asked for again, while the server answers `hasMore: false` at the true start.
  const unreachable = (label) => {
    const head = Number(label.window[0].slice(1));
    const cursor = Number(label.cursor.slice(1));
    return Math.max(0, head - cursor - 1);
  };
  assert.ok(unreachable(watermark) > 0,
    "the watermark's walk skips a span of history: the rows between it and the kept head are unreachable, and the server says hasMore:false at the true start");
  assert.equal(unreachable(retained), 0,
    "with the kept head published, every row the window dropped is fetchable again: nothing is skipped");
});

test("the rendered window never hides every row", async () => {
  // A window that asks for zero items is not "show nothing": it is the transcript painted as an
  // empty area, and the older-history row cannot rescue it — that row promises rows from *above*
  // the window, not the rows the window already holds.
  const { getVisibleRenderWindow } = await loadSubject();
  assert.deepEqual(getVisibleRenderWindow(120, 0), { startIndex: 119, hasMore: true });
  assert.deepEqual(getVisibleRenderWindow(120, -5), { startIndex: 119, hasMore: true });
  assert.deepEqual(getVisibleRenderWindow(0, 0), { startIndex: 0, hasMore: false }, "an empty list is still empty");
});


test("older-page retention evicts the newer edge and preserves its viewport anchor", async () => {
  const { trimLoadedWindow } = await loadSubject();
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}` }));
  const ids = Array.from({ length: 10 }, (_, i) => `e${i}`);
  const result = trimLoadedWindow(rows, ids, {
    visibleCount: 1, max: 4, navigated: 4, direction: "older", keepEntryIds: ["e2"],
  });
  assert.deepEqual(result.entryIds, ["e0", "e1", "e2", "e3"]);
  assert.equal(result.evicted, 6);
  assert.equal(result.keptOldestEntryId, "e0");
});

test("newer-page retention evicts the older edge and preserves its viewport anchor", async () => {
  const { trimLoadedWindow } = await loadSubject();
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}` }));
  const ids = Array.from({ length: 10 }, (_, i) => `e${i}`);
  const result = trimLoadedWindow(rows, ids, {
    visibleCount: 1, max: 4, navigated: 4, direction: "newer", keepEntryIds: ["e7"],
  });
  assert.deepEqual(result.entryIds, ["e6", "e7", "e8", "e9"]);
  assert.equal(result.evicted, 6);
  assert.equal(result.keptOldestEntryId, "e6");
});

test("byte-budget retention follows the requested navigation direction", async () => {
  const { trimLoadedWindowByBytes } = await loadSubject();
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}` }));
  const ids = Array.from({ length: 6 }, (_, i) => `e${i}`);
  const older = trimLoadedWindowByBytes(rows, ids, () => 2, {
    visibleCount: 0, bytes: 6, slack: 0, direction: "older",
  });
  assert.deepEqual(older.entryIds, ["e0", "e1", "e2"]);
  const newer = trimLoadedWindowByBytes(rows, ids, () => 2, {
    visibleCount: 0, bytes: 6, slack: 0, direction: "newer",
  });
  assert.deepEqual(newer.entryIds, ["e3", "e4", "e5"]);
});


test("newest retained cursor skips optimistic live-entry placeholders", async () => {
  const { newestRetainedEntryId } = await loadSubject();
  assert.equal(newestRetainedEntryId(["e1", "e2", "", null]), "e2");
  assert.equal(newestRetainedEntryId(["", null]), null);
});


test("retention waits for aligned message and entry-ID rows", async () => {
  const { trimLoadedWindow, trimLoadedWindowByBytes } = await loadSubject();
  const messages = Array.from({ length: 8 }, (_, i) => ({ id: `m${i}` }));
  const ids = ["e0", "e1"];
  const byCount = trimLoadedWindow(messages, ids, {
    visibleCount: 1, max: 2, navigated: 2, direction: "older",
  });
  assert.equal(byCount.evicted, 0);
  assert.equal(byCount.messages.length, 8);
  assert.equal(byCount.entryIds.length, 2);
  const byBytes = trimLoadedWindowByBytes(messages, ids, () => 10, {
    visibleCount: 1, bytes: 10, slack: 0, direction: "older",
  });
  assert.equal(byBytes.evicted, 0);
  assert.equal(byBytes.over, true);
  assert.equal(byBytes.messages.length, 8);
  assert.equal(byBytes.entryIds.length, 2);
});
