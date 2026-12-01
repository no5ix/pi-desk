// The install fingerprint: the one fact a runtime and its supervisor can agree on.
//
// A detached runtime outlives the web process on purpose, and it is meant to outlive a `next dev`
// restart, a config change and a Ctrl-C. What it cannot outlive is `npm ci` in its own checkout:
// npm deletes `node_modules` and writes a new one, and a live Node process holds **no open fd on a
// module source it has already compiled** - Node closes that fd. So the runtime keeps running with
// its dependencies gone, `lsof` shows nothing deleted, `/health` answers from memory, and the first
// thing that fails is a *lazy* import resolved by path: `@earendil-works/pi-ai`'s
// `lazyApi(() => import("./openai-completions.js"))` is the one measured in the wild. A runtime in
// that state answers `/health` with `ok` forever, and `ensureRuntime` adopts anything that answers,
// so the checkout is wedged: the web client is `connected` to a process that can no longer load its
// own code, and every restart adopts the same process.
//
// The fingerprint is npm's own install receipt, `node_modules/.package-lock.json`, which npm rewrites
// with a **new inode** at the end of every install. Measured: `npm ci` leaves the `node_modules`
// directory's own inode untouched (so the directory's inode is useless as a marker), gives the receipt
// a new inode, and leaves it alone when a dev server writes `node_modules/.cache` - which is the
// false positive this file is careful about. The receipt's *mtime* is reported and never compared: a
// `touch`, a copy, a restore, and a clock all move it without replacing anything.
//
// This file is plain JavaScript on purpose: the supervisor (`bin/runtime.mjs`) must load it with a
// bare `node`, in the one moment that matters most - when nothing is running and the app is being
// started from a shell. `lib/runtime-install-stamp.d.mts` is what TypeScript reads.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The file npm writes at the end of every install; its new inode is the proof. */
export const INSTALL_RECEIPT_RELATIVE_PATH = "node_modules/.package-lock.json";

/** How often the guard looks, and how many consecutive looks confirm a replacement. */
export const INSTALL_GUARD_INTERVAL_MS = 5_000;
export const INSTALL_GUARD_CONFIRMATIONS = 2;

/**
 * Read the fingerprint of the install tree at `cwd`.
 *
 * Never throws: "there is no `node_modules`" is an answer, and it is the loudest one.
 *
 * @param {string} cwd
 * @param {{ readFile?: (path: string) => string }} [options]
 * @returns {import("./runtime-install-stamp.mjs").RuntimeInstallStamp}
 */
export function readInstallStamp(cwd, options = {}) {
  const read = options.readFile ?? ((path) => readFileSync(path, "utf8"));
  const receiptPath = join(cwd, INSTALL_RECEIPT_RELATIVE_PATH);
  let receipt = null;
  try {
    receipt = statSync(receiptPath);
  } catch {
    // Gone, or never installed: `present: false` says so.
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
    appVersion,
  };
}

/**
 * Why the install tree is no longer the one the runtime started from, or null when it is.
 *
 * Compared: presence, the receipt's inode, its size, and the app version. Deliberately not compared:
 * the receipt's mtime, which moves for reasons that change nothing.
 *
 * @param {RuntimeInstallStamp} from the fingerprint the runtime booted with
 * @param {RuntimeInstallStamp} to the fingerprint on disk now
 * @returns {RuntimeInstallDrift | null}
 */
export function installStampDrift(from, to) {
  if (!from || !to) return null;
  if (from.present && !to.present) {
    return drift("removed", from, to,
      `${INSTALL_RECEIPT_RELATIVE_PATH} is gone: the install tree under this runtime was removed (npm ci removes it). This runtime can no longer load a dependency it has not loaded yet, so it stops.`);
  }
  if (!from.present && to.present) {
    return drift("installed", from, to,
      `${INSTALL_RECEIPT_RELATIVE_PATH} appeared: this runtime started with no install tree and one was installed under it.`);
  }
  if (from.appVersion && to.appVersion && from.appVersion !== to.appVersion) {
    return drift("version", from, to,
      `the app under this runtime changed version: ${from.appVersion} → ${to.appVersion}. Its code was replaced under it, so it stops.`);
  }
  if (from.ino && to.ino && from.ino !== to.ino) {
    return drift("reinstalled", from, to,
      `npm rewrote ${INSTALL_RECEIPT_RELATIVE_PATH} (inode ${String(from.ino)} → ${String(to.ino)}): an install ran under this runtime, so its dependencies are not the ones it loaded.`);
  }
  if (from.ino && to.ino && from.ino === to.ino && from.size !== to.size) {
    return drift("receipt", from, to,
      `npm grew or shrank ${INSTALL_RECEIPT_RELATIVE_PATH} in place (${String(from.size)} → ${String(to.size)} bytes): the installed set changed under this runtime.`);
  }
  return null;
}

function drift(kind, from, to, reason) {
  return { kind, reason, from, to };
}

/** One line for a log: what a runtime claims it was built from. */
export function formatInstallStamp(stamp) {
  if (!stamp) return "no install fingerprint (a runtime from before this check existed)";
  if (!stamp.present) return `${INSTALL_RECEIPT_RELATIVE_PATH} absent${stamp.appVersion ? `, app ${stamp.appVersion}` : ""}`;
  return `receipt inode ${String(stamp.ino)}, ${String(stamp.size)} bytes${stamp.appVersion ? `, app ${stamp.appVersion}` : ""}`;
}

/**
 * Watch a checkout's install tree for the replacement this process cannot survive.
 *
 * Poll, not a watcher: one `stat` per tick. `fs.watch` on a 600-entry `node_modules` costs an
 * FSEvents stream per runtime, and the event that matters (the directory's contents swapped) is
 * fully described by one `stat` of the receipt.
 *
 * The drift must be seen `confirmations` times in a row before the process gives up, because the
 * removal phase of an install is a window in which the receipt is legitimately missing: a runtime
 * that died at the first glimpse would kill running sessions during an install that self-heals.
 *
 * @param {{
 *   cwd: string,
 *   stamp: RuntimeInstallStamp,
 *   onDrift: (drift: RuntimeInstallDrift, strikes: number) => void,
 *   onReplace: (drift: RuntimeInstallDrift) => void,
 *   intervalMs?: number,
 *   confirmations?: number,
 *   readStamp?: (cwd: string) => RuntimeInstallStamp,
 * }} options
 * @returns {() => void} stop watching
 */
export function startInstallGuard(options) {
  const intervalMs = options.intervalMs ?? INSTALL_GUARD_INTERVAL_MS;
  const confirmations = Math.max(1, options.confirmations ?? INSTALL_GUARD_CONFIRMATIONS);
  const readStamp = options.readStamp ?? ((cwd) => readInstallStamp(cwd));
  let last = options.stamp;
  let strikes = 0;
  let stopped = false;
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
      return;
    }
    strikes += 1;
    // Compare against the *first* fingerprint, not the last seen: an install is one replacement,
    // and a tick that lands mid-install must not reset the count by comparing two halves of it.
    try {
      options.onDrift(found, strikes);
    } catch {
      // A drift report never justifies stopping the guard, and never justifies a crash.
    }
    if (strikes >= confirmations) {
      stopped = true;
      if (timer) clearTimeout(timer);
      try {
        options.onReplace(found);
      } catch {
        // The entry owns the stop; a report that throws must not prevent it.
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
