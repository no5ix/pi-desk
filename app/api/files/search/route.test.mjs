import { scrubGitShimFromPath } from "../../../../scripts/test-git.mjs";
scrubGitShimFromPath();

// The workspace search and replace route. What it reads is the security boundary
// — the file API's allow-list, links resolved before the read, `.git` and
// credential stores out of the answer, targets that cannot climb out of the
// workspace — and what it writes is the app's one guarded writer. The search half
// is asserted for the rows the panel draws; the replace half for the files it
// refuses, which is the part that keeps a replace all from eating an edit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-search-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./route.ts");
const { NextRequest } = await jiti.import("next/server");
const { fingerprint } = await jiti.import("@/lib/text-search.ts");

/**
 * A project with: two plain files, a test file, a nested file, a binary file, a
 * file in a folder a link points out of the roots, and a git directory.
 */
function fixture(files = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(base, "project-")));
  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof contents === "string" ? contents : Buffer.from(contents));
  }
  return directory;
}

async function call(directory, body) {
  const response = await POST(new NextRequest("http://localhost/api/files/search", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ cwd: directory, ...body }),
  }));
  return { status: response.status, payload: await response.json().catch(() => null) };
}

test("a search answers a row per match, with the line and the row's text", async () => {
  const directory = fixture({
    "a.txt": "one\nTODO fix this\nthree\n",
    "src/b.txt": "TODO first\nnothing\nTODO second\n",
    "src/deep/c.txt": "no marker here\n",
  });
  const { status, payload } = await call(directory, { query: "TODO" });
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.files.map((file) => file.path), ["a.txt", "src/b.txt"], "results are ordered by path");
  assert.equal(payload.totalMatches, 3);
  assert.deepEqual(
    payload.files[1].matches.map((match) => [match.line, match.column, match.preview]),
    [[1, 1, "TODO first"], [3, 1, "TODO second"]],
  );
  assert.equal(payload.files[0].fingerprint, fingerprint("one\nTODO fix this\nthree\n"), "the fingerprint is the bytes the search read");
  assert.ok(payload.files[0].mtimeMs > 0, "the disk time comes back for a replace to check against");
  assert.ok(payload.durationMs >= 0);
});

test("the options change what matches: case, whole word, regex, globs", async () => {
  const directory = fixture({
    "a.txt": "Todo todo TODO todo\ntodolist\n",
    "notes/a.md": "TODO in markdown\n",
    "notes/a.test.ts": "TODO in a test\n",
  });
  // The counts are the engine's, and each option moves them by a known amount:
  // `todolist` is one word, `^TODO` is a line start, and the globs pick files.
  assert.equal((await call(directory, { query: "todo" })).payload.totalMatches, 7);
  assert.equal((await call(directory, { query: "todo", options: { caseSensitive: true } })).payload.totalMatches, 3);
  assert.equal((await call(directory, { query: "todo", options: { wholeWord: true } })).payload.totalMatches, 6,
    "`todolist` is one word, so whole word leaves it alone");
  assert.equal((await call(directory, { query: "^TODO", options: { regex: true, caseSensitive: true } })).payload.totalMatches, 2,
    "the two line starts, and not a mid-line `TODO`");
  assert.deepEqual(
    (await call(directory, { query: "TODO", options: { include: "*.md" } })).payload.files.map((file) => file.path),
    ["notes/a.md"],
  );
  assert.equal((await call(directory, { query: "TODO", options: { exclude: "notes/" } })).payload.totalMatches, 5,
    "the folder's files are all excluded");
});

test("a file that is not text is counted, not answered as \"no matches\"", async () => {
  const directory = fixture({
    "text.txt": "needle\n",
    "blob.dat": [0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01],
    "deep/nested.bin": [0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65],
  });
  const { payload } = await call(directory, { query: "needle" });
  assert.deepEqual(payload.files.map((file) => file.path), ["text.txt"]);
  assert.equal(payload.skippedBinary, 2, "a binary file is reported as skipped, not as a file with no match");
  assert.equal(payload.scannedFiles, 1);
});

test("a search refuses a workspace it may not read, and a broken query", async () => {
  const directory = fixture({ "a.txt": "x\n" });
  globalThis.__piAllowedRootsCache = { roots: new Set([path.join(base, "somewhere-else")]), expiresAt: Date.now() + 60_000 };
  assert.equal((await call(directory, { query: "x" })).status, 403);

  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  const broken = await call(directory, { query: "a{2,1}", options: { regex: true } });
  assert.equal(broken.status, 400);
  assert.equal(broken.payload.code, "INVALID_REGEX");
  assert.equal((await call(directory, { query: "" })).payload.code, "EMPTY_QUERY");
  assert.equal((await call("relative/path", { query: "x" })).status, 400);
});

test("a link out of the roots is not searched, and the search says so by not answering", async () => {
  const directory = fixture({ "inside.txt": "needle\n" });
  const outside = path.join(base, "outside-secrets");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "needle.txt"), "needle outside the roots\n");
  fs.symlinkSync(outside, path.join(directory, "escape"));
  const { payload } = await call(directory, { query: "needle" });
  assert.deepEqual(payload.files.map((file) => file.path), ["inside.txt"],
    "a folder a link points outside the browsable roots is not a folder of this workspace");
});

test("replace writes the files the search vouches for, and keeps the source's case", async () => {
  const directory = fixture({
    "a.txt": "Todo one\ntodo two\nTODO three\n",
    "b.txt": "todo four\n",
    "c.txt": "todo five\n",
  });
  const search = await call(directory, { query: "todo" });
  assert.equal(search.payload.totalMatches, 5);
  const targets = search.payload.files.map((file) => ({ path: file.path, fingerprint: file.fingerprint, baseMtimeMs: file.mtimeMs }));

  // One file moved on disk between the search and the replace: the search's
  // offsets belong to bytes that are gone.
  const moved = path.join(directory, "c.txt");
  fs.writeFileSync(moved, "todo five\n…and a line an editor added afterwards\n");
  // One file has unsaved edits in a tab.
  const dirty = path.join(directory, "b.txt");

  const { payload } = await call(directory, {
    query: "todo",
    mode: "replace",
    replacement: "fixme",
    targets,
    dirtyPaths: [dirty],
  });
  assert.deepEqual(payload.written, [{ path: "a.txt", count: 3 }]);
  assert.deepEqual(payload.refused.map((item) => [item.path, item.reason]), [["b.txt", "dirty"], ["c.txt", "stale"]]);
  assert.equal(fs.readFileSync(path.join(directory, "a.txt"), "utf8"), "Fixme one\nfixme two\nFIXME three\n",
    "a case-blind search replaces in the source's case shape");
  assert.equal(fs.readFileSync(dirty, "utf8"), "todo four\n", "the tab's file is untouched");
  assert.ok(fs.readFileSync(moved, "utf8").includes("an editor added afterwards"), "the file that moved keeps the edit nobody searched");
  assert.equal(payload.totalReplacements, 3);
});

test("a replace target cannot climb out of the workspace, and .git is not writable", async () => {
  const directory = fixture({ "a.txt": "todo\n", ".git/config": "[core]\n" });
  const outside = path.join(base, "outside-target.txt");
  fs.writeFileSync(outside, "todo outside\n");
  const { payload } = await call(directory, {
    query: "todo",
    mode: "replace",
    replacement: "gone",
    targets: [{ path: "../outside-target.txt", fingerprint: fingerprint("todo outside\n"), baseMtimeMs: Date.now() }],
  });
  assert.deepEqual(payload.refused.map((item) => item.reason), ["denied"]);
  assert.equal(fs.readFileSync(outside, "utf8"), "todo outside\n", "the file outside the workspace is untouched");

  const gitTarget = await call(directory, {
    query: "core",
    mode: "replace",
    replacement: "nope",
    targets: [{ path: ".git/config", fingerprint: fingerprint("[core]\n"), baseMtimeMs: Date.now() }],
  });
  assert.deepEqual(gitTarget.payload.refused.map((item) => item.reason), ["denied"],
    "a repository's internals are not a file the panel replaces in");
  assert.equal(fs.readFileSync(path.join(directory, ".git/config"), "utf8"), "[core]\n");
});

test("a replace with nothing to write changes nothing, and a big request is refused", async () => {
  const directory = fixture({ "a.txt": "alpha\n" });
  const empty = await call(directory, { query: "todo", mode: "replace", replacement: "x", targets: [] });
  assert.equal(empty.status, 400);
  const targets = [{ path: "a.txt", fingerprint: fingerprint("alpha\n"), baseMtimeMs: Date.now() }];
  const noHits = await call(directory, { query: "todo", mode: "replace", replacement: "x", targets });
  assert.deepEqual(noHits.payload, { ok: true, written: [], refused: [], totalReplacements: 0 });
  assert.equal(fs.readFileSync(path.join(directory, "a.txt"), "utf8"), "alpha\n");

  const many = Array.from({ length: 501 }, () => targets[0]);
  assert.equal((await call(directory, { query: "todo", mode: "replace", replacement: "x", targets: many })).status, 413);
});

test("the listing hides what a workspace does not need searched", async () => {
  const directory = fixture({ "a.txt": "needle\n", "dist/bundle.js": "needle in the build\n", "node_modules/p/i.js": "needle in a dependency\n" });
  // Not a git repository: Git decides what is hidden (13bc2b0b2), so outside a
  // repository the walk lists the tree it was handed — only the always-hidden
  // names (.git, .DS_Store) stay out. Hiding generated folders is .gitignore's job.
  const plain = await call(directory, { query: "needle" });
  assert.deepEqual(plain.payload.files.map((file) => file.path), ["a.txt", "dist/bundle.js", "node_modules/p/i.js"]);

  // A repository: git answers, and git's ignore rules are the workspace's rules.
  const repo = fixture({ "a.txt": "needle\n", "dist/bundle.js": "needle in the build\n", ".gitignore": "dist/\n" });
  const { execFileSync } = await import("node:child_process");
  let initialised = true;
  try {
    execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
  } catch {
    initialised = false;
  }
  if (!initialised) return;
  const listed = await call(repo, { query: "needle" });
  assert.deepEqual(listed.payload.files.map((file) => file.path), ["a.txt"],
    "a gitignored folder is not searched, because it is not part of the project");
});
