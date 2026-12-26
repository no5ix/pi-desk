import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// "Loading session..." is a fact about the conversation the reader switched to, not about
// the one call that raised it. A background read - the connected resnapshot of a stream
// reconnect (hooks/useAgentSession.connected-resnapshot.test.mjs pins that call), the
// stream_gap repair, the agent_end sync, the reconcile net - is issued with
// showLoading = false and takes a ticket that abandons the open read. The open read used
// to clear the flag in a finally guarded by "showLoading && ... && isCurrent()", so the
// abandoned open read skipped it, and a background read that then failed (mobile: deadline,
// dead socket, 404) cleared nothing either: the spinner of the switch sat over an empty
// list forever, and scrolling up had no rows to page from - the report that switching to
// a session on a phone left it stuck on "Loading session...". Ownership is a ref keyed by
// session id; the first settle of that conversation (rows, failure, 404) with nothing
// newer in flight owns the release, and a released flag is released for good.

const source = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function loadSessionBody() {
  const start = source.indexOf("  const loadSession = useCallback");
  assert.notEqual(start, -1, "loadSession is present");
  const end = source.indexOf("  const invalidateSessionReads", start);
  assert.notEqual(end, -1, "the body ends before the invalidation helper");
  return source.slice(start, end);
}

test("the spinner has a named owner, keyed by conversation", () => {
  assert.match(source, /const loadingOwnerRef = useRef<string | null>\(null\);/);
  // The identity switch raises the flag, so it ends the departed conversation ownership:
  // a background read of the session being left must not clear the new one spinner.
  assert.match(source, /setLoading\(!isNew\);\s*(?:\/\/[^\n]*\n\s*)+loadingOwnerRef\.current = null;/);
});

test("a showLoading read takes ownership before it asks", () => {
  const load = loadSessionBody();
  assert.match(
    load,
    /if \(showLoading\) \{\s*setLoading\(true\);\s*loadingOwnerRef\.current = sid;\s*\}/,
    "the read that paints the spinner is the read that signs for it",
  );
});

test("rows landing for the owned conversation end the flag, whoever carried them", () => {
  const load = loadSessionBody();
  assert.match(
    load,
    /messagesLoaded = true;\s*if \(loadingOwnerRef\.current === sid\) \{[\s\S]*?setLoading\(false\);\s*loadingOwnerRef\.current = null;/,
    "a reconnect resnapshot that fills the list ends the spinner the open read raised",
  );
  assert.ok(!/messagesLoaded = true;\s*if \(showLoading\) setLoading\(false\);/.test(load),
    "the call-local flag is gone from the success site: a showLoading=false resnapshot landing rows while the open read is abandoned must not leave the flag true");
});

test("every way out of the owned read releases the flag - failure, 404, deadline, abandoned-then-failed resnapshot", () => {
  const load = loadSessionBody();
  assert.match(
    load,
    /const peerInFlight =\s*loadFlightsRef\.current\.has\(flightKey === sid \?/,
    "a newer in-flight peer of the same conversation owns the release",
  );
  assert.match(load, /: sid\);/);
  assert.match(
    load,
    /if \(!messagesLoaded && isCurrent\(\) && !peerInFlight && loadingOwnerRef\.current === sid\) \{\s*setLoading\(false\);\s*loadingOwnerRef\.current = null;\s*\}/,
    "the settle that leaves no rows ends the flag it owns, once",
  );
  assert.ok(!/if \(showLoading && !messagesLoaded && isCurrent\(\)\) setLoading\(false\);/.test(load),
    "the old guard is gone: it only cleared for the caller whose ticket the background read stole");
});

test("the call that strands the flag is the quiet resnapshot of a reconnect", () => {
  // This test pins the pair: the reducer issues the load with showLoading=false (pinned by
  // useAgentSession.connected-resnapshot.test.mjs), and the ownership above owns the
  // release when that quiet read fails.
  const reducer = source.slice(source.indexOf("case \"connected\":"));
  assert.match(reducer.slice(0, 2000), /loadSession\(connectedSid, false, true\)/);
});

test("the ticket sequence and its guards are untouched", () => {
  const load = loadSessionBody();
  assert.match(load, /const loadTicket = sessionLoadSequenceRef\.current\.take\(\);/);
  assert.match(load, /const isCurrent = \(\) => \(\n\s*sessionIdRef\.current === sid\n\s*&& sessionGenerationRef\.current === sessionGeneration\n\s*&& sessionLoadSequenceRef\.current\.isLatest\(applyTicket\)\n\s*\);/);
});
