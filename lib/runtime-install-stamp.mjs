// The install fingerprint: the one fact a runtime and its supervisor can agree on.
//
// A detached runtime outlives the web process on purpose, and it is meant to outlive a `next dev`
// restart, a config change, a Ctrl-C **and an `npm ci`**. The runtime is the user's daemon: it serves
// their agents, and nothing that touches the install tree ends it. Only the user ends it - `npm run
// dev:stop`, `node bin/runtime.mjs stop`, `runtime.shutdown`, `SIGINT`/`SIGTERM`.
//
// What the fingerprint is for, then, is not killing anything. It is the difference between a runtime
// that is current and a runtime that is serving an older tree than the checkout has on disk - news
// the UI, `/health`, `/status` and the supervisor must be able to state, because the measured outage
// was the silent kind: a live Node process holds **no open fd on a module source it has already
// compiled**, so after `npm ci` the runtime answers `/health` from memory, `lsof` shows nothing
// deleted, and the first visible failure is a *lazy* import resolved by path - `@earendil-works/pi-ai`'s
// `lazyApi(() => import("./openai-completions.js"))` is the one measured in the wild.
//
// Two facts, and they get opposite answers:
//
//   - **The tree was rewritten with the same content.** `npm ci` from an unchanged `package-lock.json`
//     installs the identical set, and npm's receipt lands with a **new inode** and identical bytes.
//     Measured on the user's machine: five restarts, receipt size `434098` every time, inode moving
//     each time. Nothing the runtime loads changed, so it keeps running and re-baselines its stamp.
//     An inode comparison alone called that a reason to stop a daemon that was serving six agents.
//   - **The tree really moved.** The receipt's bytes differ, or the app version moved. The runtime
//     keeps running on the tree it booted from - that is what keeps the agents alive - and says so,
//     naming the user's own restart command. A page can read it, the supervisor can print it, and
//     `npm run ci:safe -- --stop-runtime` is how the user chooses to move to the new tree.
//
// The fingerprint is npm's own install receipt, `node_modules/.package-lock.json`, which npm rewrites
// at the end of every install, plus the app version. Measured: `npm ci` leaves the `node_modules`
// directory's own inode untouched (so the directory's inode is useless as a marker), gives the receipt
// a new inode, and leaves the receipt alone when a dev server writes `node_modules/.cache` - the false
// positive this file is careful about. The receipt's *mtime* is reported and never compared: a
// `touch`, a copy, a restore and a clock all move it without replacing anything.
//
// The receipt's **bytes** are the content fact. Its `packages` map carries every installed package's
// version, resolved target and `integrity`, so equal bytes means npm resolved and wrote the identical
// set - and the payload `bin/prepare-terminal.js` stages in `postinstall` is derived from that set, so
// equal bytes cover it too. That is what makes "identical" a claim the runtime is entitled to make.
//
// This file is plain JavaScript on purpose: the supervisor (`bin/runtime.mjs`) must load it with a
// bare `node`, in the one moment that matters most - when nothing is running and the app is being
// started from a shell. `lib/runtime-install-stamp.d.mts` is what TypeScript reads.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The file npm writes at the end of every install; its bytes are the content, its inode proves a rewrite. */
export const INSTALL_RECEIPT_RELATIVE_PATH = "node_modules/.package-lock.json";

/**
 * How often the guard looks, and how many consecutive looks confirm a change.
 *
 * The guard reports; it never ends a process, so these are about how fast the app learns the news,
 * not about how fast a daemon dies.
 */
export const INSTALL_GUARD_INTERVAL_MS = 5_000;
export const INSTALL_GUARD_CONFIRMATIONS = 2;

/**
 * How long a receipt may stay missing before the guard calls it news.
 *
 * The removal half of an install is a window in which the receipt is legitimately gone - measured:
 * park, then ~10 s of `npm ci`. A missing receipt that outlasts that window is a checkout with no
 * install tree, which the user should hear about; it is still not a reason to stop a running daemon.
 */
export const INSTALL_GUARD_TRANSIENT_MS = 180_000;

/** The three answers a comparison can give. */
export const INSTALL_DRIFT_SEVERITIES = ["none", "transient", "changed"];

/**
 * Read the fingerprint of the install tree at `cwd`.
 *
 * Never throws: "there is no `node_modules`" is an answer, and it is the loudest one.
 *
 * @param {string} cwd
 * @param {{ readFile?: (path: string) => string, readReceipt?: (path: string) => string }} [options]
 * @returns {import("./runtime-install-stamp.mjs").RuntimeInstallStamp}
 */
export function readInstallStamp(cwd, options = {}) {
  const read = options.readFile ?? ((path) => readFileSync(path, "utf8"));
  const readReceipt = options.readReceipt ?? ((path) => readFileSync(path, "utf8"));
  const receiptPath = join(cwd, INSTALL_RECEIPT_RELATIVE_PATH);
  let receipt = null;
  try {
    receipt = statSync(receiptPath);
  } catch {
    // Gone, or never installed: `present: false` says so.
  }
  let hash = "";
  if (receipt !== null && receipt.isFile()) {
    try {
      hash = hashInstallReceipt(readReceipt(receiptPath));
    } catch {
      // Unreadable in the instant we looked: the inode and size still describe the tree.
    }
  }
  let appVersion = "";
  try {
    const pkg = JSON.parse(read(join(cwd, "package.json")));
    appVersion = typeof pkg?.version === "string" ? pkg.version : "";
  } catch {
    // A checkout without a readable package.json has no version to claim.
  }
  return {
    cwd,
    receiptPath,
    present: receipt !== null && receipt.isFile(),
    ino: receipt?.ino ?? 0,
    size: receipt?.size ?? 0,
    mtimeMs: Math.round(receipt?.mtimeMs ?? 0),
    hash,
    appVersion,
  };
}

/** sha256 of the receipt's bytes: the content fact behind "the same set was installed". */
export function hashInstallReceipt(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Why the install tree is no longer the one the runtime started from, and what follows from that.
 *
 * Compared: presence, the receipt's bytes, its inode, its size, the app version. Deliberately not
 * compared: the receipt's mtime, which moves for reasons that change nothing.
 *
 * The `severity` is the part callers act on:
 *   - `none`      - the tree was rewritten with identical content. Nothing to report; re-baseline.
 *   - `transient` - the receipt is missing/appearing: the install's own window, and news only if it lasts.
 *   - `changed`   - the tree on disk is not the tree this process loads. Keep running, and say so.
 *
 * Nothing in this function stops a process. It is a verdict about a tree, never an instruction.
 *
 * @param {RuntimeInstallStamp} from the fingerprint the runtime booted with
 * @param {RuntimeInstallStamp} to the fingerprint on disk now
 * @returns {RuntimeInstallDrift | null}
 */
export function installStampDrift(from, to) {
  if (!from || !to) return null;
  if (from.present && !to.present) {
    return drift("removed", "transient", from, to,
      `${INSTALL_RECEIPT_RELATIVE_PATH} is gone: an install is running under this runtime, or the install tree was removed. The runtime keeps serving the tree it booted from; \`npm run dev:stop\` starts the next one from the tree on disk.`);
  }
  if (!from.present && to.present) {
    return drift("installed", "transient", from, to,
      `${INSTALL_RECEIPT_RELATIVE_PATH} appeared: this runtime started with no install tree and one was installed under it. \`npm run dev:stop\` makes the next runtime boot from it.`);
  }
  if (from.appVersion && to.appVersion && from.appVersion !== to.appVersion) {
    return drift("version", "changed", from, to,
      `the app under this runtime changed version: ${from.appVersion} → ${to.appVersion}. The code on disk is not the code this process loaded, so it keeps serving ${from.appVersion}; \`npm run dev:stop\` moves it to ${to.appVersion}.`);
  }
  const sameBytes = from.hash && to.hash && from.hash === to.hash;
  if (from.ino && to.ino && from.ino !== to.ino) {
    if (sameBytes) {
      // The whole point of hashing the receipt: `npm ci` from an unchanged lockfile replaces the
      // file and changes nothing. The daemon that is serving agents has no reason to hear about it.
      return drift("identical", "none", from, to,
        `npm rewrote ${INSTALL_RECEIPT_RELATIVE_PATH} (inode ${String(from.ino)} → ${String(to.ino)}) with identical content: the installed set is unchanged, so this runtime is current.`);
    }
    return drift("reinstalled", "changed", from, to,
      `npm rewrote ${INSTALL_RECEIPT_RELATIVE_PATH} (inode ${String(from.ino)} → ${String(to.ino)}) with different content: an install changed the tree under this runtime, so a dependency it has not loaded yet resolves to the new version. It keeps serving the tree it booted from; \`npm run dev:stop\` (or \`npm run ci:safe -- --stop-runtime\`) moves it to the new tree.`);
  }
  if (from.ino && to.ino && from.ino === to.ino && from.size !== to.size) {
    return drift("receipt", "changed", from, to,
      `npm grew or shrank ${INSTALL_RECEIPT_RELATIVE_PATH} in place (${String(from.size)} → ${String(to.size)} bytes): the installed set changed under this runtime. \`npm run dev:stop\` moves it to the new tree.`);
  }
  return null;
}

/** Is this verdict news the user should see? `none` (an identical rewrite) is not. */
export function isInstallDriftActionable(found) {
  return Boolean(found) && found.severity !== "none";
}

function drift(kind, severity, from, to, reason) {
  return { kind, severity, reason, from, to };
}

/** One line for a log: what a runtime claims it was built from. */
export function formatInstallStamp(stamp) {
  if (!stamp) return "no install fingerprint (a runtime from before this check existed)";
  if (!stamp.present) return `${INSTALL_RECEIPT_RELATIVE_PATH} absent${stamp.appVersion ? `, app ${stamp.appVersion}` : ""}`;
  return `receipt inode ${String(stamp.ino)}, ${String(stamp.size)} bytes${stamp.hash ? `, sha256 ${stamp.hash.slice(0, 12)}` : ""}${stamp.appVersion ? `, app ${stamp.appVersion}` : ""}`;
}

/**
 * Watch a checkout's install tree and report what it does to this process.
 *
 * Poll, not a watcher: one `stat` per tick. `fs.watch` on a 600-entry `node_modules` costs an
 * FSEvents stream per runtime, and the event that matters (the directory's contents swapped) is
 * fully described by one `stat` of the receipt plus its bytes.
 *
 * The guard has no power to end the process - that is the rule this file exists to keep. A change is
 * confirmed `confirmations` times in a row before it is reported, so the removal half of an install
 * (a window in which the receipt is legitimately gone) never reaches the UI as alarming news; a
 * receipt that stays gone past `transientMs` is reported once as `transient`.
 *
 * @param {{
 *   cwd: string,
 *   stamp: RuntimeInstallStamp,
 *   onDrift: (drift: RuntimeInstallDrift, strikes: number) => void,
 *   onAdopt?: (drift: RuntimeInstallDrift) => void,
 *   intervalMs?: number,
 *   confirmations?: number,
 *   transientMs?: number,
 *   readStamp?: (cwd: string) => RuntimeInstallStamp,
 * }} options
 * @returns {() => void} stop watching
 */
export function startInstallGuard(options) {
  const intervalMs = options.intervalMs ?? INSTALL_GUARD_INTERVAL_MS;
  const confirmations = Math.max(1, options.confirmations ?? INSTALL_GUARD_CONFIRMATIONS);
  const transientMs = Math.max(0, options.transientMs ?? INSTALL_GUARD_TRANSIENT_MS);
  const readStamp = options.readStamp ?? ((cwd) => readInstallStamp(cwd));
  let last = options.stamp;
  let strikes = 0;
  let transientSince = 0;
  // One report per distinct tree, so a running install does not restamp the UI every tick, and a
  // second, genuinely different install does get reported.
  let reported = "";
  let stopped = false;
  const fingerprintOf = (found) => `${found.kind}|${String(found.to.ino)}|${found.to.hash}|${found.to.appVersion}`;
  const tick = () => {
    if (stopped) return;
    let now;
    try {
      now = readStamp(options.cwd);
    } catch {
      return;
    }
    const found = installStampDrift(last, now);
    if (!found) {
      strikes = 0;
      transientSince = 0;
      return;
    }
    if (found.severity === "none") {
      // An identical rewrite: adopt the new inode/hash as the baseline and say it once. The guard
      // keeps running, so a later install that really changes the tree is still seen.
      last = found.to;
      strikes = 0;
      transientSince = 0;
      try {
        options.onAdopt?.(found);
      } catch {
        // A report that throws never stops the guard.
      }
      return;
    }
    strikes += 1;
    if (found.severity === "transient") {
      if (!transientSince) transientSince = Date.now();
      if (Date.now() - transientSince < transientMs) return;
    }
    // Compare against the *first* fingerprint, not the last seen: an install is one replacement, and
    // a tick that lands mid-install must not reset the count by comparing two halves of it.
    if (strikes >= confirmations) {
      const key = fingerprintOf(found);
      if (key === reported) return;
      reported = key;
      try {
        options.onDrift(found, strikes);
      } catch {
        // A drift report never justifies stopping the guard, and never justifies a crash.
      }
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** @typedef {import("./runtime-install-stamp.mjs").RuntimeInstallStamp} RuntimeInstallStamp */
/** @typedef {import("./runtime-install-stamp.mjs").RuntimeInstallDrift} RuntimeInstallDrift */
