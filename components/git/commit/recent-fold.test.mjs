// The Recent list folds like the Task Progress card: a grid track that interpolates
// 0fr -> 1fr, the list kept mounted while it closes, and the messages prefetched on
// mount so the open animates once against the final rows instead of popping open on
// the empty state and re-growing when git answered (the jitter). Each message also
// wears a hairline above it except the first.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./CommitPanel.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../../../app/native-theme.css", import.meta.url), "utf8");

test("the Recent press only toggles the fold; the messages are prefetched on mount", () => {
  assert.ok(panel.includes('aria-expanded={showRecent}'));
  assert.ok(!panel.includes('getRecentCommitMessages", { count: 20 })\n                  .then(setRecent)'), "the click no longer fetches");
  // Through useGitQuery, not a hand-rolled effect: a `cancelled` flag plus a
  // fetched-this-target guard dropped the only fetch on the effect's re-run and
  // left the panel on "no recent messages" forever.
  assert.ok(panel.includes('useGitQuery<string[]>(target, "getRecentCommitMessages", { count: 20 }, { deps: [refreshToken, reloadToken] })'), "the prefetch goes through useGitQuery");
  assert.ok(!panel.includes('recentTargetRef'), "no hand-rolled fetch guard remains");
  assert.ok(panel.includes('recentMounted') && panel.includes('recentOpen'), "the fold keeps mounted/open states");
});

test("the recent panel has no border", () => {
  assert.match(css, /\.git-recent-list \{[^}]*border: 0;/);
});

test("the fold is a 220ms grid-rows transition and unmounts after it", () => {
  assert.match(css, /\.git-recent-fold \{[^}]*grid-template-rows: 0fr;[^}]*transition: grid-template-rows 220ms/);
  assert.match(css, /\.git-recent-fold\.is-open \{[^}]*grid-template-rows: 1fr;/);
  assert.ok(panel.includes("RECENT_FOLD_MS = 220"));
});

test("a hairline divides the messages, never above the first", () => {
  assert.match(css, /\.git-recent-row \+ \.git-recent-row \{[^}]*border-top: var\(--hairline\) solid var\(--separator\);/);
});
