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
 *  - a git failure escaping the module: a 500 with no JSON body at all.
 *
 * Source-shape assertions, because the module's dependency graph reaches pi's
 * settings (`lib/file-access.ts`) and cannot be imported in a node test.
 */
test("existence is asked before authorization, so a missing side is named as missing", async () => {
  const compare = await read("./file-compare.ts");
  const loop = compare.match(/for \(const target of \[left, right\]\) \{([\s\S]*?)\n  \}/);
  assert.ok(loop, "both sides go through one gate");
  const body = loop[1];
  const statAt = body.indexOf("await fs.stat(target)");
  const gateAt = body.indexOf("authorizedReadable(target, roots)");
  const readAt = body.indexOf("await fs.readFile(target");
  assert.ok(statAt >= 0 && gateAt >= 0 && readAt >= 0, "stat, then the gate, then the bytes");
  assert.ok(statAt < gateAt, "a path that is not on disk cannot be authorized: the gate resolves symlinks, and `fs.realpath` throws on a missing path");
  assert.ok(gateAt < readAt, "nothing is read before the gate decides");
  assert.match(body, /if \(!stat\) return \{ ok: false, code: "NOT_FOUND", message: "The file is not on disk" \};/,
    "the sentence the pane translates, reachable for the side that is gone");
  assert.match(body, /stat\.isDirectory\(\)[\s\S]*?A folder cannot be compared/,
    "a folder is named as a folder, not as a file that is not on disk");
});

test("a refusal is a code the route can answer, never an exception", async () => {
  const compare = await read("./file-compare.ts");
  const route = await read("../app/api/files/compare/route.ts");
  // The patch's own failure. Throwing out of `compareFiles` reached a route with no
  // handler: a 500 with no JSON body, which the pane can only read as unnamed.
  assert.match(compare, /\.catch\(\(\) => null\);/);
  assert.match(compare, /if \(patch === null\) \{[\s\S]{0,500}?return \{ ok: false, code: "DIFF_FAILED"/,
    "a git failure is a code, not an escape");
  assert.match(compare, /await fs\.readFile\(target, "utf8"\)\.catch\(\(\) => null\);/, "a read that fails is a value, not a throw");
  assert.match(compare, /if \(text === null\) \{[\s\S]{0,400}?code: "DENIED"/,
    "a side that will not read is named, and never thrown through the route");
  for (const code of ["DENIED", "NOT_FOUND", "TOO_LARGE", "BINARY", "DIFF_FAILED"]) {
    assert.match(compare, new RegExp(`${code}: \\d+`), `${code} answers with a status`);
  }
  assert.match(route, /code: result\.code/, "the code travels to the client, which names the refusal in the app's words");
  assert.match(route, /"Cache-Control": "no-store"/, "a comparison is disk state: a cached answer is a pane showing bytes the disk no longer holds");
});

test("the pair's text travels with the patch", async () => {
  const compare = await read("./file-compare.ts");
  assert.match(compare, /ok: true, patch, identical: patch\.trim\(\) === "", aContent: readTexts\[0\] \?\? "", bContent: readTexts\[1\] \?\? ""/,
    "Monaco's diff editor needs the two documents; a patch alone cannot lay out columns, fold, or switch to unified");
  const route = await read("../app/api/files/compare/route.ts");
  assert.match(route, /aContent: result\.aContent,\s*\n\s*bContent: result\.bContent,/);
});

test("the comparison is fetched as disk state, now", async () => {
  const viewer = await read("../components/FileViewer.tsx");
  const compare = viewer.match(/const fetchCompareDiff = useCallback\([\s\S]*?\n  \}, \[\]\);/);
  assert.ok(compare, "the pair has its own fetch, with no working-tree dependency");
  assert.match(compare[0], /cache: "no-store"/);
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
