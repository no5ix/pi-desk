// Where Next's CLI is, and what a launcher says when it is not there.
//
// The old launchers ended their resolution chain with a path built out of a string -
// `path.join(pkgDir, "node_modules", "next", "dist", "bin", "next")` - and spawned it
// whether or not it existed. In a worktree that had no `npm ci` yet, `npm run dev --port 30143`
// printed Node's loader stack (`Cannot find module …`), which named neither the missing
// install nor the command that fixes it.

import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { resolveNextBin, nextBinCandidates, describeMissingNextBin } = require("../bin/next-launch.js");

const repoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-next-launch-"));
  return dir;
}

test("a checkout with no installed dependencies names the cause and the fix", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(() => resolveNextBin(dir), (error) => {
    assert.match(error.message, /Next\.js CLI is not installed/);
    assert.match(error.message, new RegExp(dir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")));
    assert.match(error.message, /no node_modules/);
    assert.match(error.message, /npm ci/);
    // Node's own stack is what the user reported: it is the thing this replaces.
    assert.equal(error.message.includes("Cannot find module"), false);
    return true;
  });
});

test("an incomplete install says so without blaming the checkout", async (t) => {
  const dir = await fixture();
  await mkdir(path.join(dir, "node_modules"), { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(() => resolveNextBin(dir), /install is incomplete/);
});

test("next's published bin and a fixture's .js bin both resolve", async (t) => {
  for (const name of ["next", "next.js"]) {
    const dir = await fixture();
    await mkdir(path.join(dir, "node_modules/next/dist/bin"), { recursive: true });
    await writeFile(path.join(dir, "node_modules/next/package.json"), JSON.stringify({ name: "next", version: "0.0.0" }));
    const bin = path.join(dir, "node_modules/next/dist/bin", name);
    await writeFile(bin, "process.exit(0);\n");
    t.after(() => rm(dir, { recursive: true, force: true }));
    // macOS hands out /var as a symlink to /private/var; resolution returns the real path.
    assert.equal(resolveNextBin(dir), realpathSync(bin), name);
  }
});

test("a directory with no next package resolves nothing, so the message lists the search", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const candidates = nextBinCandidates(dir);
  assert.ok(candidates.length >= 2);
  assert.ok(candidates.every((candidate) => candidate.includes("next")));
  const message = describeMissingNextBin(dir);
  for (const candidate of candidates) assert.ok(message.includes(candidate));
});

test("this checkout's installed next resolves for the launchers", async (t) => {
  const resolved = nextBinCandidates(repoDir).find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  if (!resolved) {
    t.skip("node_modules is not installed in this checkout; run npm ci to exercise the real path");
    return;
  }
  assert.equal(resolveNextBin(repoDir), resolved);
  assert.match(resolved, /next[/\\]dist[/\\]bin[/\\]next/);
});
