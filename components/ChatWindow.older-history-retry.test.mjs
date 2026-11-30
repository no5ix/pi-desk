import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("older history can be retried from scroll and upward wheel intent while the sentinel stays visible", () => {
  assert.match(source, /container\.addEventListener\("scroll", onScroll, \{ passive: true \}\)/);
  assert.match(source, /container\.addEventListener\("wheel", onWheel, \{ passive: true \}\)/);
  assert.match(source, /if \(event\.deltaY < 0\) loadOlderPage\(\)/);
  assert.match(source, /container\.removeEventListener\("scroll", onScroll\)/);
  assert.match(source, /container\.removeEventListener\("wheel", onWheel\)/);
});

test("an older-page request owns its lock and a stale request cannot unlock another session", () => {
  assert.match(source, /olderPageRequestRef = useRef<\{ sessionId: string; requestId: number \} \| null>\(null\)/);
  assert.match(source, /const requestLock = \{ sessionId: sid, requestId: \+\+olderPageRequestIdRef\.current \}/);
  assert.match(source, /if \(olderPageRequestRef\.current !== requestLock\) return/);
  assert.match(source, /olderPageRequestRef\.current = null;\s+loadingOlderRef\.current = false/);
});

test("a session switch invalidates the previous session's older-page lock", () => {
  assert.match(source, /loadingOlderRef\.current = false;\s+olderPageRequestRef\.current = null;/);
});

test("an unsuccessful older-page request retains the cursor timestamp cooldown", () => {
  assert.match(source, /Date\.now\(\) - asked\.at < OLDER_PAGE_RETRY_MS/);
  const request = source.match(/void loadContext\(sid, activeLeafId, oldestId\)[\s\S]*?\.finally\(\(\) => \{/);
  assert.ok(request, "the older-page request and cleanup are present");
  assert.doesNotMatch(request[0], /olderAskRef\.current = null/,
    "a failed request must not clear the cooldown and let every wheel event hammer the endpoint");
});
