// A `Locate` press is one-time work.
//
// The branch row's `Locate` asks the commits list to jump to that ref once. The request
// lives in the panel, above the two tabs, and the log view that answers it mounts and
// unmounts with the Log / Commit tabs. A request that outlived the press was therefore
// read again by every fresh mount — its `locateStampRef` starts at zero, so a stamp that
// had been spent years ago looked new — and a reader who located a branch, went to the
// Commit tab to stage something, and came back found the list slid away to the old
// branch. The log hands the stamp back as it takes the press, and the panel drops the
// request: the list comes back where the reader left it.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const log = (await readFile(new URL("./LogPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const panel = (await readFile(new URL("../../GitPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("the log hands a Locate request back in the same effect that runs it", () => {
  const effect = /useEffect\(\(\) => \{[\s\S]*?locateRequest\.stamp === locateStampRef\.current[\s\S]*?\}, \[[^\]]*\]\);/.exec(log);
  assert.ok(effect, "the press is answered by an effect keyed on its stamp");
  assert.match(
    effect[0],
    /runLocate\(locateRequest\);[\s\S]{0,400}?onLocateHandled\?\.\(locateRequest\.stamp\);/,
    "the jump is followed by the hand-back, so the request is never answered twice",
  );
  assert.match(effect[0], /onLocateHandled[, ]/, "the handler is in the effect's dependencies");
});

test("the panel drops a Locate request that has been answered", () => {
  const handler = /const handleLocateHandled = useCallback\(\(stamp: number\) => \{[\s\S]*?\}, \[\]\);/.exec(panel);
  assert.ok(handler, "the panel owns one handler");
  assert.match(
    handler[0],
    /setLocateRequest\(\(request\) => \(request && request\.stamp <= stamp \? null : request\)\)/,
    "the answered request becomes null, and a press still in flight is kept",
  );

  // One shared `logPanel` element serves both the phone and wide layouts.
  const sites = [...panel.matchAll(/<LogPanel[\s\S]*?\/>\n/g)];
  assert.equal(sites.length, 1, "one shared log panel for both layouts");
  assert.match(sites[0][0], /locateRequest=\{locateRequest\}/, "it takes the request");
  assert.match(sites[0][0], /onLocateHandled=\{handleLocateHandled\}/, "and hands it back");
});
