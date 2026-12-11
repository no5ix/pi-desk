import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The snapshot that makes a temp file (`Untitled-2`) comparable.
 *
 * A comparison is read as a pair of paths, so the snapshot is the fact the tab's menu
 * needs. The three promises below are the ones that keep it from becoming a hole:
 *  - the write lands **inside the app's own folder**, whatever name a client sends (a
 *    name with a separator is refused, so `../` cannot walk out of it);
 *  - the size cap is the comparison's own, so a snapshot is never a file the compare
 *    route would refuse to read;
 *  - the folder is granted **for this run** — readable by the compare route, never
 *    written to the durable allow-list a restart reads back.
 */

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const store = await jiti.import("./temp-compare-store.ts");
const { getAdditionalAllowedRoots, readPersistedAllowedRoots } = await jiti.import("./allowed-roots.ts");
const { isPathWithinRoots } = await jiti.import("./path-security.ts");
const { MAX_COMPARE_BYTES } = await jiti.import("./file-compare.ts");

const written = [];

function take(name, content) {
  const result = store.writeTempCompareSnapshot(name, content);
  if (result.ok) written.push(result.path);
  return result;
}

test.after(() => {
  for (const target of written) fs.rmSync(target, { force: true });
});

test("the snapshot is a real file inside the app's compare folder, named for the tab", () => {
  const root = store.tempCompareRoot();
  assert.ok(root.includes("pi-web-compare"), `the folder is the app's own (${root})`);
  const result = take("untitled-2.md", "the buffer's words");
  assert.equal(result.ok, true, `the write succeeded: ${result.ok ? "" : result.message}`);
  assert.equal(result.path, `${root}/untitled-2.md`);
  assert.equal(fs.readFileSync(result.path, "utf8"), "the buffer's words");
  assert.equal(store.isTempComparePath(result.path), true);
  assert.equal(store.isTempComparePath(path.join(process.cwd(), "lib", "file-compare.ts")), false,
    "a file of the project is nobody's snapshot");
});

test("the snapshot folder is readable for this run and is never written down", () => {
  const result = take("untitled-7.txt", "granted for the run");
  assert.equal(result.ok, true);
  const roots = getAdditionalAllowedRoots();
  assert.equal(isPathWithinRoots(result.path, roots), true,
    "the compare route authorizes both sides through the same set, so the snapshot must be inside it");
  const persisted = readPersistedAllowedRoots();
  assert.ok(!persisted.some((root) => store.isTempComparePath(root)),
    "a disposable folder is not a grant a restart reads back");
});

test("the name is a single file name, so the write cannot leave the folder", () => {
  const escapes = ["../outside.md", "nested/inside.md", "..", ".", "a\\b.md", "evil/../../x.md"];
  for (const name of escapes) {
    const result = store.writeTempCompareSnapshot(name, "x");
    assert.equal(result.ok, false, `${name} is refused`);
    assert.equal(result.code, "BAD_NAME", `${name} is refused as a name, not as a size`);
  }
  assert.equal(store.writeTempCompareSnapshot("   ", "x").code, "BAD_NAME", "a blank name is not a file");
});

test("a buffer bigger than the comparison's cap is refused", () => {
  const result = store.writeTempCompareSnapshot("untitled-3.md", "x".repeat(MAX_COMPARE_BYTES + 1));
  assert.equal(result.ok, false);
  assert.equal(result.code, "TOO_LARGE");
});

test("the sweep removes stale snapshots and keeps the fresh ones", () => {
  const result = take("untitled-sweep.md", "fresh");
  assert.equal(result.ok, true);
  const stale = path.join(store.tempCompareRoot(), "untitled-stale.md");
  fs.writeFileSync(stale, "old");
  const tenDays = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(stale, tenDays, tenDays);
  const removed = store.sweepTempCompareSnapshots();
  assert.ok(removed >= 1, "the stale snapshot goes");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(result.path), true, "the one the reader just wrote stays");
});
