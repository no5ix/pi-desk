import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Switching to a session whose saved scroll position is not at the tail hides the transcript while
// the page walks back to the anchor row (`visibility: hidden` on the scroll container). That hide
// is only safe while *every* way out of the walk reveals it again. The reveal used to live on the
// happy path alone, and `loadContext` answers a 404, a runtime outage, a dead socket or its own
// deadline by throwing: the exception escaped the body, the `finally` only handed the paging right
// back, and the conversation stayed an empty box — header, task card and composer painted normally,
// no spinner, no "Load earlier", no Retry — until the reader switched away and back.

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

function restoreBody() {
  const start = source.indexOf("  useEffect(() => {\n    const position = pendingScrollRestore;\n    const sessionId = session?.id;");
  assert.notEqual(start, -1, "the scroll-restore effect is present");
  const end = source.indexOf("\n  }, [", start);
  assert.notEqual(end, -1);
  return source.slice(start, end);
}

test("a page walk that fails still reveals the transcript", () => {
  const body = restoreBody();
  const locate = body.slice(body.indexOf("const locate = async () => {"));
  assert.ok(locate.length > 200, "the walk is inside the effect");

  // The throw is owned, and the reveal is in the finally, not only after the loop.
  assert.match(locate, /let reveal = true;/, "the walk decides who owns the reveal");
  assert.match(locate, /\n\s*\}\s*catch\s*\{/, "a page read that throws is caught: an unowned rejection never runs the reveal");
  const tail = locate.slice(locate.indexOf("} finally {"));
  assert.notEqual(tail, "", "the walk has a finally");
  assert.match(
    tail,
    /if \(reveal && !controller\.signal\.aborted\) \{\s*scrollToBottom\("instant"\);\s*setPendingScrollRestore\(null\);\s*\}/,
    "the reveal runs on every way out of the walk, including a throw",
  );

  // The anchor row owns its own reveal (the layout effect scrolls to it), so the walk must not
  // yank the view to the tail on the way there.
  const anchorReady = locate.slice(locate.indexOf("context.entryIds.includes(position.anchorEntryId)"));
  assert.match(anchorReady, /reveal = false;\s*setRestoreAnchorReady\(true\);/, "the anchor row reveals the transcript, not the walk");

  // The hidden box is still the mechanism, so the reveal is the guarantee that matters.
  assert.match(source, /visibility: pendingScrollRestore && !loading \? "hidden" : undefined,/);
});

test("a conversation with no rows says so instead of painting an empty box", () => {
  // An empty window is a real state: a session file carrying only its header, a 404 for an id the
  // sidebar still lists, a read that answered an empty page. It must never be a silent empty area.
  const spinner = source.indexOf("t(\"chat.loadingSession\")");
  const empty = source.indexOf("t(\"chat.sessionEmpty\")");
  const rows = source.indexOf("const rendered: ReactNode[] = [];");
  assert.ok(spinner > 0 && empty > 0, "both sentences exist");
  assert.ok(spinner < empty && empty < rows,
    "the list answers an empty window with a sentence, between the spinner and the rows");
  assert.match(source, /\)\s*:\s*messages\.length === 0 \? \(/,
    "the empty window is decided from the loaded rows, not from a loading flag");
});

test("a leaf change restarts scroll restoration instead of discarding its target", () => {
  const body = restoreBody();
  const cleanup = body.slice(body.lastIndexOf("return () => {"));
  assert.match(cleanup, /controller\.abort\(\);[\s\S]*?restoreStartedRef\.current = false;/,
    "the interrupted walk releases its own controller and allows the next leaf's effect to restart");
  assert.doesNotMatch(cleanup, /setPendingScrollRestore\(null\)/,
    "a live leaf advance must not erase an anchor that may still exist on the new active branch");
});

test("scroll restoration supersedes an in-flight page and owns the shared lock", () => {
  const locate = restoreBody().slice(restoreBody().indexOf("const locate = async () => {"));
  assert.match(locate, /historyPageAbortRef\.current\?\.abort\(\);[\s\S]*?lock\?\.invalidate\(\);[\s\S]*?const token = lock\?\.claim\(sessionId/);
  assert.match(locate, /if \(!token\) \{[\s\S]*?setRestoreAnchorReady\(true\);[\s\S]*?return;\s*\}/,
    "a restore must not proceed with no paging right");
  assert.match(locate, /historyPageAbortRef\.current = controller;/,
    "the shared session/branch cleanup can abort the restore it owns");
  assert.match(locate, /lock\?\.invalidate\(\);\s*setLoadingOlder\(false\);\s*setLoadingNewer\(false\);/,
    "superseding either paging direction must not leave its loading indicator stuck");
  const tail = locate.slice(locate.indexOf("} finally {"));
  assert.match(tail, /if \(historyPageAbortRef\.current === controller\) historyPageAbortRef\.current = null;/);
  assert.match(tail, /if \(lock\?\.owner\(\) === token\) \{\s*lock\.release\(token\);/,
    "a stale restore cannot release a newer request's lock");
});
