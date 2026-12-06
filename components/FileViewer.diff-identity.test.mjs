import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The Diff tab's request identity.
 *
 * A file tab carries three answers to "show me this file's diff": the session's
 * record, a commit's change, and a comparison pair. One tab shows one of them, and
 * the pane's own rule (`diffSource`) picks the session when it is set. The shape
 * this file pins is the one that ignored that:
 *
 *  - The commit's SHA was read from a **ref** in the fetch and in the effect that
 *    asks for it. A ref is not a dependency: switching commits re-ran the fetch,
 *    and the request it built named the commit the tab was first opened with,
 *    forever. The tab sat on commit A's diff under commit B, and the file row that
 *    only asks for Diff mode never fetched at all, so the pane said "no changes".
 *  - The answer's staleness guard was a counter in the fetch. It answers the race
 *    between two answers, not the switch: nothing cleared the previous diff, the
 *    denial, or the loading flag when the tab moved to another file, repository,
 *    commit, session, or pair.
 *
 * The rules are source-shape assertions, the way the other file-viewer pins read.
 */
test("the commit the tab was opened from is a dependency of its diff", async () => {
  const viewer = await read("./FileViewer.tsx");
  const fetch = viewer.match(/const fetchGitDiff = useCallback\([\s\S]*?\n  \}, \[cwd, diffCommitSha\]\);/);
  assert.ok(fetch, "the git-diff fetch is one callback keyed by the repository and the commit");
  // The request's ref must come from the callback's **own value**, not from a ref
  // read at call time: the shape that read a ref built the request from the commit
  // the tab was first opened with, because a ref is not a dependency and the
  // callback was never rebuilt.
  assert.match(fetch[0], /if \(diffCommitSha\) params\.set\("ref", diffCommitSha\);/,
    "the commit names the request");
  assert.doesNotMatch(viewer, /diffCommitShaRef/,
    "no ref stands between the tab and its request: a ref is not a dependency, and the request was built from the value the tab opened with");

  const effect = viewer.match(/useEffect\(\(\) => \{\s*\n\s*if \(compareWith\) return;\s*\n\s*void fetchGitDiff\(filePath\);\s*\n\s*\}, \[([^\]]*)\]\);/);
  assert.ok(effect, "the working-tree/commit fetch is its own effect");
  assert.match(effect[1], /diffCommitSha/, "a commit switch is a new request, not a request that ignores the switch");
});

test("moving the tab resets the diff's state, and only the new answer fills it", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /const diffIdentity = `\$\{cwd \?\? ""\}\|\$\{filePath \?\? ""\}\|\$\{compareWith \?\? ""\}\|\$\{diffCommitSha \?\? ""\}\|\$\{diffSessionId \?\? ""\}`;/,
    "one key for the whole question the Diff tab is answering");
  const reset = viewer.match(/useEffect\(\(\) => \{[\s\S]*?setGitDiff\(null\);[\s\S]*?setGitDiffDenial\(null\);[\s\S]*?setGitDiffLoading\(false\);[\s\S]*?setGitDiffResolved\(false\);[\s\S]*?setSessionDiff\(null\);[\s\S]*?setPreferGitDiff\(false\);\s*\n\s*\}, \[diffIdentity[^\]]*\]\);/);
  assert.ok(reset, "a new identity clears the previous diff, its denial, its loading and resolved flags, and the session's answer");
  assert.ok(reset[0].includes("setGitDiffDenial(null)"), "the denial is cleared — the answer for one repository is not a fact about the next");
});

test("the answers stay guarded against a late reply", async () => {
  const viewer = await read("./FileViewer.tsx");
  // Guards the shape above depends on: they answer the race, the reset answers the
  // switch, and neither replaces the other.
  assert.match(viewer, /const requestId = \+\+gitDiffRequestRef\.current;/);
  assert.match(viewer, /if \(requestId !== gitDiffRequestRef\.current\) return;/,
    "an answer that is not the newest request's changes nothing");
  const session = viewer.match(/const requestId = \+\+sessionDiffRequestRef\.current;[\s\S]*?\n  \}, \[[^\]]*diffSessionId[^\]]*\]\);/);
  assert.ok(session, "the session's record is fetched by a guarded callback keyed by the session it reads");
});

test("a comparison is read-only, and never a second draft of its left file", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /const canEdit = !compareWith\n\s*&& \(untitled \|\| \(!isBinary && !isDeletedDiff && isEditableExtension\(filePath\)\)\);/,
    "a tab labelled `a ↔ b` that offers Edit opens a second live draft of the same path, each on its own auto-save");
});

test("a comparison the reader left is cancelled, and its silence is not a refusal", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /compareAbortRef\.current\?\.abort\(\);/, "the previous pair's request is retired");
  assert.match(viewer, /signal: controller\.signal/, "the request itself is cancellable: two file reads and a `git diff --no-index`, up to 2 MB per side");
  assert.match(viewer, /if \(controller\.signal\.aborted\) return;/,
    "a cancelled pair is not a failed pair — the pane does not answer a request the app retired with 'the comparison did not load'");
  assert.match(viewer, /useEffect\(\(\) => \(\) => compareAbortRef\.current\?\.abort\(\), \[\]\);/, "closing the tab cancels it");
});

test("a comparison hands the diff view its right file, not the left one's identity", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /modifiedPath=\{compareWith\}/,
    "the pair's second file names the second model and picks its tokenizer; a git or session diff passes null and keeps one language");
});
