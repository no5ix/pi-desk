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

test("the URL → state effect ignores the shell's own replace in flight", () => {
  // handleNewSession clears the selection and then replaces the URL, and the
  // replace lands in a transition commit later than the state. In that window
  // the address bar names the session the page has just left, and the effect
  // reopening it is the project row's "+" that appeared to do nothing (the new
  // composer unmounted under the old conversation). Every shell URL write arms
  // the in-flight flag; any searchParams commit releases it; while armed, the
  // effect follows only navigation the shell did not write.
  assert.match(source, /const urlWritePendingRef = useRef\(false\);/);
  assert.match(source, /urlWritePendingRef\.current = true;/);
  assert.match(source, /if \(urlWritePendingRef\.current\) return;/);
  assert.match(source, /useEffect\(\(\) => \{\s*urlWritePendingRef\.current = false;\s*\}, \[searchParams\]\);/);
  // The flag release is declared before the URL → state effect so the same
  // commit releases the flag first and only then follows the URL.
  assert.ok(
    source.indexOf("urlWritePendingRef.current = false;") < source.indexOf("const urlSessionId = searchParams"),
    "the release effect must run before the URL → state effect",
  );
  // A write to the URL the address bar already carries lands no searchParams
  // commit, so it must never arm the flag: a flag with no landing commit would
  // mute the URL → state effect for the rest of the page's life.
  assert.match(source, /const replaceUrl = useCallback\(\(url: string\) =>/);
  assert.match(source, /if \(target === `\$\{path\}\$\{window\.location\.search\}`\) return;/);
  // Every shell URL write goes through the helper, not a bare router.replace.
  const bareWrites = source.split("\n").filter((line) => /router\.replace\(/.test(line) && !line.includes("url, { scroll: false })") && !line.trimStart().startsWith("//"));
  assert.deepEqual(bareWrites, [], `router.replace calls must go through replaceUrl: ${bareWrites.join(" | ")}`);
});
