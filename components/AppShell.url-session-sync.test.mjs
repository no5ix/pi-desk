import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("the session URL drives the page after mount", () => {
  // The URL's `session` param is read once at mount (initialNavigation) and every
  // selection writes it with router.replace. Without a URL → state effect, the
  // browser's Back changes only the address bar and the page keeps the
  // conversation the last click chose: on a phone, Back from an opened subagent
  // run left the URL naming the parent session over the subagent's transcript,
  // and the parent's report read as "no report in this session".
  assert.match(source, /const urlSessionId = searchParams\?\.get\("session"\) \?\? null;/);
  assert.match(source, /if \(!urlSessionId\) return;/);
  assert.match(source, /if \(selectedSession\?\.id === urlSessionId\) return;/);
  assert.match(source, /void handleOpenSession\(urlSessionId, undefined, true\);/);
  // Mount is initialNavigation's job: the first run of the effect is skipped.
  assert.match(source, /const urlSessionSyncRef = useRef\(true\);/);
});

test("Back does not re-write the URL it arrived on", () => {
  // handleSelectSession's production guard: a router.replace whose URL is
  // already the current one is the Suspense remount loop. The URL-sync open is
  // a restore: the URL already names the conversation, so it must not replace.
  assert.match(
    source,
    /const handleOpenSession = useCallback\(async \(sessionId: string, entryId\?: string, isRestore = false\) =>/,
  );
  assert.match(source, /handleSelectSession\(catalogued, isRestore, entryId\);/);
  assert.match(source, /handleSelectSession\(data\.info, isRestore, entryId\);/);
});
