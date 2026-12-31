import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Opening a session used to paint only when the standard 50-row read finished.
// `wholeTurns=1` grows that tail to whole turns, and on a tool-heavy session the
// response measured 289 rows / 502 KB (bench over an 18.1 MB session): the phone
// pays that in transfer, JSON parse + normalize, and rendering ~290 rows, which is
// the 5 to 10 seconds of "Loading session...". The open now seeds the screen with
// a small whole-turn tail (tail=12 answers 26 rows / 41 KB measured) and the
// authoritative forced read follows with the full window - the same two-stage
// shape the snapshot fast path already uses. These assertions pin the shape: the
// seed is small, non-forced and stateless; the forced read stays the single
// authoritative one, so the disk-probe budget and the run-state resume pinned by
// useAgentSession.test.mjs and session-load-order.test.mjs stay intact.

const source = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const lazy = readFileSync(new URL("../lib/chat-lazy-load.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the first-paint tail is a whole-turn window, sized for the first screen", () => {
  const value = lazy.match(/export const FIRST_PAINT_TAIL_TURNS = (\d+);/);
  assert.ok(value, "lib/chat-lazy-load.ts exports FIRST_PAINT_TAIL_TURNS");
  assert.equal(Number(value[1]), 12);
});

test("loadSession forwards the requested tail to the session route", () => {
  const load = source.slice(source.indexOf("  const loadSession = useCallback"), source.indexOf("  const loadContext = useCallback"));
  assert.match(load, /options\?: \{ force\?: boolean; rebranch\?: boolean; tail\?: number \}/);
  assert.match(load, /if \(options\?\.tail\) params\.set\("tail", String\(options\.tail\)\);/);
});

test("a cold open seeds a small window and then runs the one forced read", () => {
  const mount = source.slice(source.indexOf("// Load session on mount"), source.indexOf("sessionHookMountedRef.current = false"));
  assert.match(mount, /const coldOpen = !cached && !promoted;/, "the seed is only for a cold open: a snapshot restore and a promoted new session keep their existing single forced read");
  const seed = /const seedLoad = coldOpen\n\s*\? loadSession\(session\.id, true, false, \{ tail: FIRST_PAINT_TAIL_TURNS \}\)\n\s*: null;/;
  assert.match(mount, seed, "the seed carries the loading flag, asks no state (the forced read owns the run-state resume) and never forces");
  const fill = /\)\.then\(\(showLoading\) => loadSession\(session\.id, showLoading, true, \{ force: true \}\)\);/;
  assert.match(mount, fill, "the forced read stays the authoritative fill of the full window; showLoading re-arms only when the seed failed");
});
