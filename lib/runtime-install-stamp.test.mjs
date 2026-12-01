// The install fingerprint: the fact a runtime cannot fake from memory.
//
// The outage this pins, measured on a real machine: `npm ci` in a checkout whose dev server and Pi
// SDK runtime were live. The runtime outlives the server by design, and npm deletes the dependencies
// it loads lazily - `@earendil-works/pi-ai`'s `lazyApi(() => import("./openai-completions.js"))` is
// the path in the measured error. Node holds no fd on a module it already compiled, so `lsof` shows
// nothing deleted and `/health`, which touches no disk, answers `ok` forever.
//
// The first fix for that was to stop the runtime, and the user's `npm ci` habit showed the price: a
// daemon serving six agents died over a rewrite that changed nothing. So the fingerprint's job is to
// **tell the two rewrites apart**:
//
//   - `npm ci` from an unchanged lockfile: the receipt's inode moves, its **bytes** do not (measured:
//     `434098 bytes` at every boot, a new inode every time). Not drift. The runtime stays, current.
//   - a real change: the bytes moved, or the app version moved. Drift - reported, never fatal.
//
// Measured here, and the reason the inode is still in the stamp: `npm ci` leaves the `node_modules`
// directory's own inode alone, gives the receipt a new inode, and leaves the receipt alone when a dev
// server writes `node_modules/.cache` - the false positive that would report a change that happened.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  INSTALL_RECEIPT_RELATIVE_PATH,
  formatInstallStamp,
  installStampDrift,
  isInstallDriftActionable,
  readInstallStamp,
  startInstallGuard,
} from "./runtime-install-stamp.mjs";

function checkout({ version = "0.15.0", receipt = "{}" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-install-stamp-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-web", version }));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, INSTALL_RECEIPT_RELATIVE_PATH), receipt);
  return dir;
}

test("the fingerprint names npm's install receipt, its bytes, and the app version", () => {
  const dir = checkout({ version: "1.2.3", receipt: "{\"lockfileVersion\":3}" });
  try {
    const stamp = readInstallStamp(dir);
    assert.equal(stamp.present, true);
    assert.equal(stamp.receiptPath, join(dir, "node_modules/.package-lock.json"));
    assert.equal(stamp.appVersion, "1.2.3");
    assert.ok(stamp.ino > 0 && stamp.size > 0);
    assert.match(stamp.hash, /^[0-9a-f]{64}$/, "the content fact is a sha256 of the receipt's bytes");
    assert.match(formatInstallStamp(stamp), /inode \d+, \d+ bytes, sha256 [0-9a-f]{12}, app 1\.2\.3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing install tree is an answer, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-install-stamp-empty-"));
  try {
    const stamp = readInstallStamp(dir);
    assert.equal(stamp.present, false);
    assert.equal(stamp.ino, 0);
    assert.match(formatInstallStamp(stamp), /absent/);
    // "no tree at all, then a tree installed under us" is a replacement too.
    assert.equal(installStampDrift(stamp, readInstallStamp(dir))?.kind, undefined);
    const after = (() => {
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      writeFileSync(join(dir, INSTALL_RECEIPT_RELATIVE_PATH), "{}");
      return readInstallStamp(dir);
    })();
    assert.equal(installStampDrift(stamp, after)?.kind, "installed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm ci replaces the receipt with different content, and the drift names the cause and the fix", () => {
  const dir = checkout({ receipt: "{\"packages\":{}}" });
  try {
    const booted = readInstallStamp(dir);
    // The shape of `npm ci`: the tree is removed, then written again. `rename` stands in for npm's
    // write-with-a-fresh-inode, which is the fact the rule reads.
    const replacement = join(dir, "new-receipt.json");
    writeFileSync(replacement, "{\"packages\":{\"next\":{}}}");
    const from = statSync(join(dir, INSTALL_RECEIPT_RELATIVE_PATH)).ino;
    const to = statSync(replacement).ino;
    assert.notEqual(from, to, "the fixture really does produce a new inode, as npm ci does");
    renameSync(replacement, join(dir, INSTALL_RECEIPT_RELATIVE_PATH));

    const found = installStampDrift(booted, readInstallStamp(dir));
    assert.ok(found, "the replacement is seen");
    assert.equal(found.kind, "reinstalled");
    assert.equal(found.severity, "changed", "a tree that really moved is news");
    assert.ok(isInstallDriftActionable(found));
    assert.match(found.reason, /npm rewrote node_modules\/\.package-lock\.json/);
    assert.match(found.reason, /inode \d+ → \d+/);
    assert.match(found.reason, /keeps serving the tree it booted from/, "and the sentence never promises to stop anything");
    assert.match(found.reason, /npm run dev:stop/, "it names the user's command");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm ci from an unchanged lockfile is not drift: the inode moves, the content does not", () => {
  // The case the user lives in, and the one that killed a daemon serving six agents: the same install
  // written again. Proven here the way npm does it - a new inode, identical bytes.
  const receipt = "{\"lockfileVersion\":3,\"packages\":{\"next\":{\"version\":\"15.0.0\"}}}";
  const dir = checkout({ receipt });
  try {
    const booted = readInstallStamp(dir);
    const replacement = join(dir, "new-receipt.json");
    writeFileSync(replacement, receipt);
    assert.notEqual(statSync(replacement).ino, booted.ino, "npm's write really does give the receipt a new inode");
    renameSync(replacement, join(dir, INSTALL_RECEIPT_RELATIVE_PATH));

    const found = installStampDrift(booted, readInstallStamp(dir));
    assert.equal(found?.kind, "identical", "the rewrite is seen for what it was");
    assert.equal(found.severity, "none");
    assert.equal(isInstallDriftActionable(found), false, "and it is not news: nothing the runtime loads changed");
    assert.match(found.reason, /identical content/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dev server writing node_modules/.cache is not drift", () => {
  // The false positive this rule is written to avoid: a runtime must not be stopped, and a session
  // must not be interrupted, because a build cache appeared.
  const dir = checkout();
  try {
    const booted = readInstallStamp(dir);
    mkdirSync(join(dir, "node_modules/.cache/turbo"), { recursive: true });
    writeFileSync(join(dir, "node_modules/.cache/turbo/x"), "cached");
    assert.equal(installStampDrift(booted, readInstallStamp(dir)), null, "a cache write changes no dependency");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the receipt's mtime is reported and never compared", () => {
  // A `touch`, a restore, a copy and a clock all move an mtime without replacing a package. The
  // runtime must stay up for all of them.
  const dir = checkout();
  try {
    const booted = readInstallStamp(dir);
    const path = join(dir, INSTALL_RECEIPT_RELATIVE_PATH);
    const atime = statSync(path).atime;
    utimesSync(path, atime, new Date(atime.getTime() - 60_000));
    const touched = readInstallStamp(dir);
    assert.notEqual(touched.mtimeMs, booted.mtimeMs, "the fixture moved the mtime");
    assert.equal(installStampDrift(booted, touched), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the receipt changing size in place is drift: an install added to the tree", () => {
  const dir = checkout({ receipt: "{\"a\":1}" });
  try {
    const booted = readInstallStamp(dir);
    writeFileSync(join(dir, INSTALL_RECEIPT_RELATIVE_PATH), "{\"a\":1,\"b\":2,\"c\":3}");
    const found = installStampDrift(booted, readInstallStamp(dir));
    assert.equal(found?.kind, "receipt");
    assert.equal(found?.severity, "changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an app version that moved under the runtime is drift", () => {
  // `npm ci` after a `git pull` that bumped the version: the code this process loaded is not the
  // code on disk. The runtime keeps serving the old one and says so, in the user's words.
  const from = { present: true, ino: 1, size: 10, mtimeMs: 1, hash: "a".repeat(64), appVersion: "0.15.0", cwd: "/a", receiptPath: "/a/r" };
  const to = { ...from, appVersion: "0.16.0" };
  const found = installStampDrift(from, to);
  assert.equal(found?.kind, "version");
  assert.equal(found?.severity, "changed");
  assert.match(found.reason, /0\.15\.0 → 0\.16\.0/);
});

test("a receipt that is gone is news, not a death sentence", () => {
  // The removal half of an install. `transient` is the report: loud if it lasts past the install's own
  // window, and never a reason to stop a daemon that is serving agents.
  const dir = checkout();
  try {
    const booted = readInstallStamp(dir);
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    const found = installStampDrift(booted, readInstallStamp(dir));
    assert.equal(found?.kind, "removed");
    assert.equal(found?.severity, "transient");
    assert.match(found.reason, /an install is running under this runtime/);
    assert.match(found.reason, /keeps serving the tree it booted from/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two stamps with no tree in either are the same tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-install-stamp-none-"));
  try {
    const stamp = readInstallStamp(dir);
    assert.equal(installStampDrift(stamp, readInstallStamp(dir)), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the guard reports a confirmed drift, and has no power to end the process", async () => {
  // The old contract was `onReplace` - "the second sighting ends the process" - and it is gone: the
  // runtime is the user's daemon. The guard's only output is a report, confirmed so the install's own
  // removal window is not the news.
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const drifted = { ...booted, ino: 2, hash: "b".repeat(64) };
  const seen = [];
  const adopted = [];
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 20,
    confirmations: 2,
    readStamp: () => drifted,
    onDrift: (found, strikes) => seen.push({ kind: found.kind, severity: found.severity, strikes }),
    onAdopt: (found) => adopted.push(found.kind),
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  release();
  assert.ok(seen.length >= 1, `the drift is reported once confirmed: ${JSON.stringify(seen)}`);
  assert.ok(seen[0].strikes >= 2, "the report waits for a confirmation: " + JSON.stringify(seen));
  assert.equal(seen[0].kind, "reinstalled");
  assert.equal(seen[0].severity, "changed");
  assert.deepEqual(adopted, [], "an identical rewrite is not this tree");
});

test("the guard adopts an identical rewrite, says it once, and keeps watching the tree", async () => {
  // The user's `npm ci` on an unchanged lockfile: re-baseline the stamp, report nothing, and stay
  // armed - a later install that really changes the tree must still be reported.
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const rewritten = { ...booted, ino: 2 };
  const changed = { ...booted, ino: 3, hash: "c".repeat(64) };
  let current = rewritten;
  const adopted = [];
  const seen = [];
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 15,
    confirmations: 1,
    readStamp: () => current,
    onDrift: (found) => seen.push(found.kind),
    onAdopt: (found) => adopted.push(found.kind),
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(adopted, ["identical"], "the identical rewrite is adopted exactly once");
  assert.deepEqual(seen, [], "and it is not reported as drift");
  current = changed;
  await new Promise((resolve) => setTimeout(resolve, 80));
  release();
  assert.deepEqual(seen, ["reinstalled"], `the guard is still armed for a real change: ${JSON.stringify(seen)}`);
});

test("the guard reports one tree once, so a long install does not restamp the UI every tick", async () => {
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const drifted = { ...booted, ino: 2, hash: "b".repeat(64) };
  const seen = [];
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 10,
    confirmations: 1,
    readStamp: () => drifted,
    onDrift: (found) => seen.push(found.kind),
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  assert.deepEqual(seen, ["reinstalled"], `one report per tree: ${JSON.stringify(seen)}`);
});

test("the guard gives up its timer on release, so a stopping process is not held open", async () => {
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  let ticks = 0;
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 10,
    readStamp: () => { ticks += 1; return booted; },
    onDrift: () => { throw new Error("never drifts"); },
    onAdopt: () => { throw new Error("never adopts"); },
  });
  release();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(ticks, 0, "released before the first tick");
});

test("an install's own removal window is never reported as news", async () => {
  // The receipt is legitimately gone while `npm ci` runs. A drift that disappears is not news, and
  // the count does not accumulate across the halves of one install.
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const sequence = [{ ...booted, present: false, hash: "" }, booted, booted, booted, booted];
  let index = 0;
  const seen = [];
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 15,
    confirmations: 2,
    readStamp: () => sequence[Math.min(index++, sequence.length - 1)],
    onDrift: (found) => seen.push(found.kind),
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  release();
  assert.deepEqual(seen, [], `a self-healing install window says nothing: ${JSON.stringify(seen)}`);
});

test("a receipt that stays gone past the install window is reported once, and nothing more happens", async () => {
  // The same absence, long enough to be real news: a checkout with no install tree. `transientMs` is
  // the budget, and the report is the end of it - the guard has no stop to call.
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, hash: "a".repeat(64), appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const gone = { ...booted, present: false, ino: 0, size: 0, hash: "" };
  const seen = [];
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 15,
    confirmations: 1,
    transientMs: 0,
    readStamp: () => gone,
    onDrift: (found) => seen.push({ kind: found.kind, severity: found.severity }),
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  release();
  assert.deepEqual(seen, [{ kind: "removed", severity: "transient" }], `reported once: ${JSON.stringify(seen)}`);
});
