import assert from "node:assert/strict";
import test from "node:test";

import { openFileTab } from "./file-tab-state.ts";
import { compareTabId, isSameComparePair, isCompareTabId } from "../lib/file-compare-ui.ts";

/**
 * A tab's diff source is one choice, not three fields.
 *
 * A file tab can carry the diff a session recorded, the change a commit made, and a
 * comparison pair. The pane shows one (`diffSource` prefers the session, then the
 * commit, then the pair), and the shape this replaces **merged** the fields:
 *
 *  - Clicking a commit's file row on a tab that came from an `Edited files` card
 *    set the commit and left the session set. The pane kept showing the session's
 *    diff, silently, under a row the reader had just clicked.
 *  - An `Edited files` card opening a tab that remembered a commit kept the commit
 *    the same way.
 *  - Clicking the file itself (a plain open) returned the tab unchanged, so a tab
 *    opened as a diff kept painting that diff under a click that asked for the file.
 *
 * Naming one source therefore writes all three, and a plain open clears them.
 */
const base = {
  id: "file:/repo/a.ts",
  label: "a.ts",
  filePath: "/repo/a.ts",
  viewerRevision: 3,
  viewerState: { displayMode: "diff", wrapLines: false, scrollTop: 400, scrollLeft: 0, tocOpen: false },
};

const open = (tabs, input) => openFileTab(tabs, { fileName: "a.ts", filePath: "/repo/a.ts", tabId: base.id, ...input });

test("a commit's row replaces the session diff a tab carried", () => {
  const tabs = [{ ...base, diffSessionId: "sess-1" }];
  const next = open(tabs, { modeHint: "diff", diffCommitSha: "abc123" });
  const tab = next[0];
  assert.equal(tab.diffCommitSha, "abc123");
  assert.equal(tab.diffSessionId, null, "the session's record is not a diff the reader can no longer see, and it outranks the commit");
  assert.notEqual(tab.viewerRevision, base.viewerRevision, "the pane remounts to answer the new source");
});

test("a session's card replaces the commit a tab carried", () => {
  const tabs = [{ ...base, diffCommitSha: "abc123" }];
  const next = open(tabs, { modeHint: "diff", diffSessionId: "sess-2" });
  assert.equal(next[0].diffSessionId, "sess-2");
  assert.equal(next[0].diffCommitSha, null, "one source per tab: the commit is cleared, not kept beside it");
});

test("a comparison replaces both", () => {
  const tabs = [{ ...base, diffSessionId: "sess-1", diffCommitSha: "abc123" }];
  const next = open(tabs, { modeHint: "diff", compareWith: "/repo/b.ts" });
  assert.equal(next[0].compareWith, "/repo/b.ts");
  assert.equal(next[0].diffSessionId, null);
  assert.equal(next[0].diffCommitSha, null);
});

test("clicking the file asks for the file, and the tab stops being a diff", () => {
  const tabs = [{ ...base, diffCommitSha: "abc123" }];
  const next = open(tabs, {});
  const tab = next[0];
  assert.equal(tab.diffCommitSha, null);
  assert.equal(tab.diffSessionId, null);
  assert.equal(tab.compareWith, null);
  assert.equal(tab.viewerState.displayMode, "edit", "the tab's recorded mode stops claiming a diff (the file's default is Edit)");
  assert.equal(tab.viewerState.scrollTop, 400, "the reader's place in the file survives the mode change");
  assert.notEqual(tab.viewerRevision, base.viewerRevision);
});

test("the same request twice changes nothing", () => {
  const tabs = [{ ...base, diffCommitSha: "abc123" }];
  assert.equal(open(tabs, { diffCommitSha: "abc123" }), tabs, "the tab already answers this source");
  // Asking for the Diff tab explicitly is an activation, and the viewer remounts to
  // answer it (the mode is applied at mount). What must not change is the source.
  const reopened = open(tabs, { modeHint: "diff", diffCommitSha: "abc123" })[0];
  assert.equal(reopened.diffCommitSha, "abc123");
  assert.equal(reopened.diffSessionId, null);
  assert.ok(reopened.viewerRevision > base.viewerRevision, "the pane remounts so the Diff tab applies again");
  const plain = [{ ...base, diffCommitSha: null, diffSessionId: null, compareWith: null }];
  assert.equal(open(plain, {}), plain, "a plain open of a tab that carries no diff is the tab the reader has");
});

test("the comparison's tab id is the pair, in either order", () => {
  // Two spellings of one pair opened two live tabs: two viewers, two pairs of
  // Monaco models, two copies of both files, for the comparison the reader asked
  // for once. The shell and the panel's own record now ask the same builder.
  assert.equal(compareTabId("/repo/a.ts", "/repo/b.ts"), compareTabId("/repo/b.ts", "/repo/a.ts"));
  assert.ok(isCompareTabId(compareTabId("/repo/a.ts", "/repo/b.ts")));
  assert.ok(isSameComparePair("/repo/b.ts", "/repo/a.ts", "/repo/a.ts", "/repo/b.ts"));
  assert.ok(!isSameComparePair("/repo/a.ts", "/repo/b.ts", "/repo/a.ts", "/repo/c.ts"));
  assert.notEqual(compareTabId("/repo/a.ts", "/repo/b.ts"), `file:/repo/a.ts`);
});
