import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The Diff tab of a large file, and the worker the diff is computed in.
 *
 * Two separate ways the tab failed on a file the size of `app/native-theme.css`
 * (795 KB, 24,050 lines), both invisible in a small fixture:
 *
 * 1. A large file's answer carries the two sides and **no patch** (the patch's
 *    size cap). The viewer accepted an answer only when it carried a patch, so
 *    that answer was thrown away and the tab read as "no changes" — the tab
 *    never reached the Monaco renderer at all.
 * 2. Monaco's diff algorithm runs in `editorWorkerService`. Nothing defined
 *    `MonacoEnvironment` on the diff path, and Monaco's fallback for a page with
 *    no worker is to run that service **on the main thread**: a 24k-line diff
 *    there freezes the page. The `Edit` panel installs the worker; a Diff tab
 *    opened before any Edit tab has no such loader, so the diff loader has to
 *    install it itself.
 *
 * Both rules are source-shape assertions, the way the other file-viewer pins
 * read: the point is that neither end of the contract regresses quietly.
 */

test("a diff answer is accepted for a patch OR for the two sides", async () => {
  const viewer = await read("./FileViewer.tsx");
  const fetch = viewer.match(/const fetchGitDiff = useCallback\([\s\S]*?\n  \}, \[cwd, diffCommitSha\]\);/);
  assert.ok(fetch, "the viewer's git-diff fetch is one callback");
  assert.match(fetch[0], /if \(diffCommitSha\) params\.set\("ref", diffCommitSha\);/,
    "the commit the tab was opened from is in the callback's own dependencies, so a commit switch is a new request — the shape that omitted it kept showing commit A's diff under commit B");
  const body = fetch[0];
  assert.match(body, /typeof next\.patch === "string"\s*\n?\s*\|\| \(typeof next\.original === "string" && typeof next\.modified === "string"\)/,
    "a sides-only answer is a diff: the cap drops the patch for a large file, so a rule that asks only for a patch throws that answer away");
  // The old rule, verbatim: accepted only a patch. It must not come back.
  assert.doesNotMatch(body, /setGitDiff\(response\.ok && next\.supported && typeof next\.patch === "string" \? next : null\)/,
    "the patch-only accept rule is the regression this file pins");
});

test("the compare answer is accepted for a patch OR for the two sides", async () => {
  const viewer = await read("./FileViewer.tsx");
  const fetch = viewer.match(/const fetchCompareDiff = useCallback\([\s\S]*?\n  \}, \[\]\);/);
  assert.ok(fetch, "the comparison has its own fetcher, with no working-tree dependency");
  const compare = fetch[0];
  assert.match(compare,/cache: "no-store"/, "a comparison is disk state, asked now");
  assert.match(compare, /setGitDiff\(sides \? \{ supported: true, \.\.\.sides \} : null\);/,
    "a comparison whose answer carries the pair is rendered, not refused for the missing patch");
  assert.match(compare, /const sides = typeof next\.aContent === "string" && typeof next\.bContent === "string"/,
    "the pair is read from the compare route's field names and handed over as the diff's two sides");
});

test("the two diffs are asked on their own reasons", async () => {
  // A comparison is two files on disk. Keying its fetch on the panel's folder and
  // on the finished-run signal — the working tree's reasons — re-read the whole
  // pair (two files, one `git diff --no-index`, megabytes) every time the panel
  // changed folder or an agent run ended.
  const viewer = await read("./FileViewer.tsx");
  const gitEffect = viewer.match(/useEffect\(\(\) => \{\s*\n\s*if \(compareWith\) return;\s*\n\s*void fetchGitDiff\(filePath\);\s*\n\s*\}, \[([^\]]*)\]\);/);
  assert.ok(gitEffect, "the working-tree fetch is its own effect, off for a comparison");
  assert.match(gitEffect[1], /gitRefreshKey/);
  assert.match(gitEffect[1], /diffCommitSha/);
  const compareEffect = viewer.match(/useEffect\(\(\) => \{\s*\n\s*if \(!compareWith\) return;\s*\n\s*void fetchCompareDiff\(filePath, compareWith\);\s*\n\s*\}, \[([^\]]*)\]\);/);
  assert.ok(compareEffect, "the comparison fetch is its own effect");
  assert.doesNotMatch(compareEffect[1], /gitRefreshKey|cwd/, "the pair is not re-read on the working tree's reasons");
});

test("the renderer is chosen by what the answer carries", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /const diffHasSides = typeof activeDiff\?\.original === "string" && typeof activeDiff\?\.modified === "string";/,
    "one rule names the pair's presence");
  assert.match(viewer, /diffPane \? \(\s*\n\s*<MonacoDiffView/,
    "the pair goes to Monaco's diff editor. The condition names the pair the pane paints, not the record's raw pair: the reader's own words belong on the right side of a pane they can type in (`FileViewer.diff-edit.test.mjs`), and the pair is null exactly when no answer carries a pair");
  assert.match(viewer, /<DiffView patch=\{activeDiff\?\.patch \?\? ""\} \/>/,
    "an answer with only a patch keeps the patch renderer (a session's own record of a file)");
});

test("the diff loader installs Monaco's worker environment before the core", async () => {
  const diff = await read("./MonacoDiffView.tsx");
  const loader = diff.match(/function loadMonacoForDiff\(languages: readonly string\[\]\)[\s\S]*?\n\}/);
  assert.ok(loader, "the diff view loads Monaco through one loader");
  const call = loader[0].indexOf("ensureMonacoWorkerEnvironment()");
  const core = loader[0].indexOf('import("monaco-editor/esm/vs/editor/edcore.main")');
  assert.ok(call > -1, "the diff loader asks for the worker environment");
  assert.ok(call < core,
    "before Monaco is imported: the environment is the page global Monaco reads when it builds its first worker, and the diff algorithm is that worker's work");
});

test("one module answers Monaco's worker ask, and both Monaco loaders ask it", async () => {
  const shared = await read("./monaco-worker-environment.ts");
  const editor = await read("./CodeEditor.tsx");
  const diff = await read("./MonacoDiffView.tsx");
  assert.match(shared, /if \(label !== "editorWorkerService"\) return silentWorker\(\);/,
    "the stub goes to the language labels only");
  assert.match(shared, /new Worker\(\s*new URL\("\.\/editor-worker\.js", import\.meta\.url\),\s*\{ type: "module" \},?\s*\)/,
    "editorWorkerService gets the real worker — a silent worker for that label makes the diff never answer");
  // The asset rule: the worker file has to sit beside the module that names it.
  const workerFile = await read("./editor-worker.js");
  assert.ok(workerFile.includes("editor.worker"), "the worker asset is the editor worker Monaco asks for");
  for (const [name, source] of [["CodeEditor.tsx", editor], ["MonacoDiffView.tsx", diff]]) {
    assert.match(source, /import \{ ensureMonacoWorkerEnvironment \} from "\.\/monaco-worker-environment";/,
      `${name} uses the shared environment`);
    assert.match(source, /ensureMonacoWorkerEnvironment\(\);/,
      `${name} installs it when it loads Monaco`);
  }
  // One implementation: a second component that writes the global by hand is a
  // second rule about which label gets what, and the two drift.
  assert.equal(editor.match(/globalScope\.MonacoEnvironment =/g)?.length ?? 0, 0,
    "CodeEditor no longer defines the environment inline");
});
