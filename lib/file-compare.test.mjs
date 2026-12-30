import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The file tree's "Select for Compare" answers.
 *
 * A comparison is two files on disk, and every way it can fail has to say which
 * way. The shape this replaces asked the authorization gate **first**, and the gate
 * resolves the path with `fs.realpath`, which throws for a path that is not there.
 * So the app's own "the file is not on disk" sentence was unreachable, and what the
 * reader met was a permission story:
 *
 *  - a file deleted between marking and comparing: "Both files must be inside a
 *    browsable folder";
 *  - a folder marked as a side: "The file is not on disk";
 *  - an unauthorized, missing, oversized, or binary side.
 *
 * Source-shape assertions, because the module's dependency graph reaches pi's
 * settings (`lib/file-access.ts`) and cannot be imported in a node test.
 */
test("each side is validated before it is read, and the two sides are read concurrently", async () => {
  const compare = await read("./file-compare.ts");
  const reader = compare.match(/async function readComparableFile\([\s\S]*?\n\}/);
  assert.ok(reader, "each path has one ordered authorization and read pipeline");
  const body = reader[0];
  const statAt = body.indexOf("await fs.stat(target)");
  const gateAt = body.indexOf("authorizedReadable(target, roots)");
  const readAt = body.indexOf('await fs.readFile(target, "utf8")');
  assert.ok(statAt >= 0 && gateAt >= 0 && readAt >= 0);
  assert.ok(statAt < gateAt && gateAt < readAt, "stat, authorization, then bytes");
  assert.match(body, /code: "NOT_FOUND"/);
  assert.match(body, /code: "DENIED"/);
  assert.match(body, /code: "TOO_LARGE"/);
  assert.match(body, /code: "BINARY"/);
  assert.match(compare, /Promise\.all\(\[[\s\S]*?readComparableFile\(left, roots\),[\s\S]*?readComparableFile\(right, roots\)/);
  assert.match(compare, /if \(!a\.ok\) return a;[\s\S]*?if \(!b\.ok\) return b;/,
    "left-to-right failure precedence stays deterministic");
});

test("the server does not calculate a diff that Monaco recalculates", async () => {
  const compare = await read("./file-compare.ts");
  const route = await read("../app/api/files/compare/route.ts");
  // Ignore documentation: the regression is about executable server code,
  // not a comment explaining why the old implementation was removed.
  const executable = compare
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(executable, /GitExecutor|diff --no-index/);
  assert.match(compare, /identical: a\.content === b\.content/);
  assert.match(compare, /aContent: a\.content/);
  assert.match(compare, /bContent: b\.content/);
  assert.match(route, /aContent: result\.aContent,\s*\n\s*bContent: result\.bContent,/);
  assert.doesNotMatch(route, /patch: result\.patch/);
  assert.match(route, /"Cache-Control": "no-store"/);
});

test("the diff editor warms Monaco while the server reads file data", async () => {
  const viewer = await read("../components/FileViewer.tsx");
  const compare = viewer.match(/const fetchCompareDiff = useCallback\([\s\S]*?\n  \}, \[\]\);/)?.[0] ?? "";
  const git = viewer.match(/const fetchGitDiff = useCallback\([\s\S]*?\n  \}, \[[\s\S]*?\]\);/)?.[0] ?? "";
  assert.match(compare, /preloadMonacoDiffForPaths\(\[targetPath, pairWith\]\)/);
  assert.match(git, /preloadMonacoDiffForPaths\(\[targetPath\]\)/);
  const monaco = await read("../components/MonacoDiffView.tsx");
  assert.match(monaco, /export function preloadMonacoDiffForPaths/);
});

test("the comparison is fetched as disk state, now", async () => {
  const viewer = await read("../components/FileViewer.tsx");
  const compare = viewer.match(/const fetchCompareDiff = useCallback\([\s\S]*?\n  \}, \[\]\);/);
  assert.ok(compare, "the pair has its own fetch, with no working-tree dependency");
  assert.match(compare[0], /cache: "no-store"/);
  assert.match(compare[0], /setCompareState\(sides/);
  assert.doesNotMatch(compare[0], /next\.patch/);
  // The refusal sentence is chosen by the code, and an unknown code falls back to
  // the app's "the comparison did not load" line rather than the server's English.
  assert.match(viewer, /DIFF_FAILED: "files\.compareLoadFailed"/);
  assert.match(viewer, /const compareFailureKey = compareState\?\.status === "failed" && compareState\.code\s*\n\s*\? COMPARE_FAILURE_KEYS\[compareState\.code\]\s*\n\s*: "files\.compareLoadFailed";/);
  assert.match(viewer, /t\(compareFailureKey\)/, "the app's words, not the server's English");
});

test("the cap is per file, and it answers as too large", async () => {
  const compare = await read("./file-compare.ts");
  assert.match(compare, /export const MAX_COMPARE_BYTES = 2 \* 1024 \* 1024;/);
  assert.match(compare, /stat\.size > MAX_COMPARE_BYTES[\s\S]*?code: "TOO_LARGE"/);
});
