// The install fingerprint: the fact a runtime cannot fake from memory.
//
// The outage this pins, measured on a real machine: `npm ci` in a checkout whose dev server and Pi
// SDK runtime were live. The runtime outlives the server by design, and npm deletes the dependencies
// it loads lazily - `@earendil-works/pi-ai`'s `lazyApi(() => import("./openai-completions.js"))` is
// the path in the measured error. Node holds no fd on a module it already compiled, so `lsof` shows
// nothing deleted and `/health`, which touches no disk, answers `ok` forever. `ensureRuntime` adopts
// any runtime that answers, so every restart re-adopted the same broken process, and the checkout
// could not be brought back by restarting the web server.
//
// The fingerprint is npm's install receipt. Measured here, and the reason the rule is what it is:
// `npm ci` leaves the `node_modules` directory's own inode alone, gives the receipt a new inode, and
// leaves the receipt alone when a dev server writes `node_modules/.cache` - the false positive that
// would otherwise stop a runtime for a reason that changed nothing.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  INSTALL_RECEIPT_RELATIVE_PATH,
  formatInstallStamp,
  installStampDrift,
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

test("the fingerprint names npm's install receipt, and the app version", () => {
  const dir = checkout({ version: "1.2.3", receipt: "{\"lockfileVersion\":3}" });
  try {
    const stamp = readInstallStamp(dir);
    assert.equal(stamp.present, true);
    assert.equal(stamp.receiptPath, join(dir, "node_modules/.package-lock.json"));
    assert.equal(stamp.appVersion, "1.2.3");
    assert.ok(stamp.ino > 0 && stamp.size > 0);
    assert.match(formatInstallStamp(stamp), /inode \d+, \d+ bytes, app 1\.2\.3/);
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

test("npm ci replaces the receipt, and the drift names the cause", () => {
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
    assert.match(found.reason, /npm rewrote node_modules\/\.package-lock\.json/);
    assert.match(found.reason, /inode \d+ → \d+/);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an app version that moved under the runtime is drift", () => {
  // `npm ci` after a `git pull` that bumped the version: the code this process loaded is not the
  // code on disk, and mixing the two is what the protocol version exists to prevent.
  const from = { present: true, ino: 1, size: 10, mtimeMs: 1, appVersion: "0.15.0", cwd: "/a", receiptPath: "/a/r" };
  const to = { ...from, appVersion: "0.16.0" };
  const found = installStampDrift(from, to);
  assert.equal(found?.kind, "version");
  assert.match(found.reason, /0\.15\.0 → 0\.16\.0/);
});

test("a receipt that is gone is the loudest drift", () => {
  const dir = checkout();
  try {
    const booted = readInstallStamp(dir);
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    const found = installStampDrift(booted, readInstallStamp(dir));
    assert.equal(found?.kind, "removed");
    assert.match(found.reason, /npm ci removes it/);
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

test("the guard marks the drift, and only ends the process once it is confirmed", async () => {
  // The removal phase of an install is a window in which the receipt is legitimately missing: a
  // runtime that died at the first glimpse would kill running sessions during an install that
  // self-heals. So the first sighting is a report, the second is a stop.
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const drifted = { ...booted, ino: 2 };
  const seen = [];
  let replaced = null;
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 20,
    confirmations: 2,
    readStamp: () => drifted,
    onDrift: (found, strikes) => seen.push({ kind: found.kind, strikes }),
    onReplace: (found) => { replaced = found; },
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  release();
  assert.ok(seen.length >= 2, `the drift is reported on every sighting: ${JSON.stringify(seen)}`);
  assert.equal(seen[0].strikes, 1);
  assert.ok(replaced, "the second sighting ends the process");
  assert.equal(replaced.kind, "reinstalled");
});

test("the guard gives up its timer on release, so a stopping process is not held open", async () => {
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  let ticks = 0;
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 10,
    readStamp: () => { ticks += 1; return booted; },
    onDrift: () => { throw new Error("never drifts"); },
    onReplace: () => { throw new Error("never replaced"); },
  });
  release();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(ticks, 0, "released before the first tick");
});

test("a drift that disappears resets the count, so a self-healing window never stops a runtime", async () => {
  const booted = { present: true, ino: 1, size: 1, mtimeMs: 1, appVersion: "1", cwd: "/a", receiptPath: "/a/r" };
  const sequence = [{ ...booted, present: false }, booted, booted, booted, booted];
  let index = 0;
  const strikes = [];
  let replaced = false;
  const release = startInstallGuard({
    cwd: "/a",
    stamp: booted,
    intervalMs: 15,
    confirmations: 2,
    readStamp: () => sequence[Math.min(index++, sequence.length - 1)],
    onDrift: (_found, count) => strikes.push(count),
    onReplace: () => { replaced = true; },
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  release();
  assert.deepEqual(strikes, [1], "one sighting, then the tree is back and the count is reset");
  assert.equal(replaced, false, "a self-healing install window does not kill a running runtime");
});
