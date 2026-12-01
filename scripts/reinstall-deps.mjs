#!/usr/bin/env node
// `npm run ci:safe`: reinstall this checkout's dependencies, in the state the checkout is really in.
//
// Plain `npm ci` deletes `node_modules` and writes a new one. Two things go wrong in a checkout that
// is being used, and both were reported by users of this app:
//
//   - `ENOTEMPTY: directory not empty, rmdir node_modules/<pkg>`, which disappears when the same
//     command is run again seconds later. npm removes the tree with parallel workers and `rmdir`s
//     each directory; anything that re-creates an entry in a directory it has just emptied - a dev
//     server in the same checkout, a second npm, an MCP server's `npm exec`, a file watcher - makes
//     that `rmdir` fail. Nothing is broken afterwards, which is why the retry succeeds and why the
//     first failure reads like a repo bug.
//   - The web server in that checkout dies mid-run, and the Pi SDK runtime that owns every running
//     agent outlives it with its dependencies deleted: a live Node process holds no fd on a module
//     it has already compiled, so it keeps answering `/health` from memory and fails only on a lazy
//     `import()`. `bin/runtime.mjs` and `runtime/main.ts` handle that half; this script is the half
//     that stops asking for it.
//
// What this script does, in order:
//
//   1. **Lock** the checkout, so two installs cannot run in it at once. A stale lock (its pid is
//      gone) is taken over, and the takeover is printed.
//   2. **Stop this checkout's runtime** - the app's own graceful stop, `/shutdown`, which journals
//      the runs, closes the listener and removes the endpoint record. No signal, no unlink.
//   3. **Find a dev server serving this checkout** by asking the operating system which processes
//      have this directory as their cwd. Refuse to install over it, and name the process, unless
//      `--stop-server` said otherwise.
//   4. **Park** `node_modules` with one atomic `rename` instead of letting npm delete it in place.
//      The install then starts against an empty directory, so there is no in-place teardown to race,
//      and a process that is still using the old tree keeps its own handles. Removing the parked tree
//      is the last step, is retried, and never fails the install.
//   5. **`npm ci`**, retried once after another park, because a filesystem can be busy for a reason
//      this script cannot see.
//
// Nothing here deletes a user's `node_modules.trash-*` tree from a previous run without sweeping it
// on the same rules, and nothing here runs a install in a checkout other than the one it was called
// from.

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, realpathSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runtimeKeyFor, runtimeStateDir, stopRuntime } from "../bin/runtime.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const PARK_PREFIX = "node_modules.trash-";
const RETRY_MS = 250;
const REMOVAL_ATTEMPTS = 3;

/** `--stop-server`, `--force`, `--keep-runtime`, `--no-sweep`, `-- <npm args>` */
export function parseArgs(argv) {
  const options = { stopServer: false, force: false, keepRuntime: false, sweep: true, npmArgs: [], cwd: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      options.npmArgs = argv.slice(i + 1);
      break;
    } else if (token === "--stop-server") options.stopServer = true;
    else if (token === "--force") options.force = true;
    else if (token === "--keep-runtime") options.keepRuntime = true;
    else if (token === "--no-sweep") options.sweep = false;
    else if (token === "--cwd") options.cwd = resolve(argv[++i] ?? ".");
    else if (token === "--help" || token === "-h") options.help = true;
    else options.npmArgs.push(token);
  }
  return options;
}

/**
 * The install lock, keyed by the checkout and kept in the runtime's state directory.
 *
 * `wx` is the whole mechanism: the second creator loses. The pid inside is what makes a lock left by
 * a killed terminal takeover-able, and the takeover is printed rather than silent, because a lock
 * that silently outlives its owner is how a checkout becomes permanently "busy".
 */
export function acquireInstallLock({ dir, key, pid = process.pid, isAlive = isProcessAlive, now = Date.now }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `install-${key}.lock`);
  const body = () => `${JSON.stringify({ pid, at: now() })}\n`;
  try {
    writeFileSync(path, body(), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return { acquired: true, path, pid, tookOver: null };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  let holder = null;
  try {
    holder = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // An unreadable lock is an old lock.
  }
  const holderPid = typeof holder?.pid === "number" ? holder.pid : 0;
  if (holderPid && isAlive(holderPid)) {
    return { acquired: false, path, holderPid, reason: `an install is already running in this checkout (pid ${String(holderPid)}, ${path})` };
  }
  try {
    writeFileSync(path, body(), { encoding: "utf8", mode: 0o600 });
    return { acquired: true, path, pid, tookOver: holderPid || null };
  } catch (error) {
    return { acquired: false, path, holderPid, reason: `the install lock ${path} could not be taken: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function releaseInstallLock(lock) {
  if (!lock?.path) return;
  try {
    rmSync(lock.path, { force: true });
  } catch {
    // A lock that cannot be removed expires with its pid.
  }
}

/**
 * Move a directory out of the way with one `rename`, retried.
 *
 * `rename` is atomic and costs nothing, so the install starts immediately; a process still using the
 * old tree keeps its handles, and the tree is deleted afterwards where a busy directory cannot stop
 * the install. `EPERM`/`ENOTEMPTY`/`EBUSY` are the same busy-directory family as npm's `ENOTEMPTY`, so
 * they are retried, and a park that keeps failing is reported with the reason rather than hidden.
 */
export function parkTree({ path, to, attempts = REMOVAL_ATTEMPTS, rename = renameSync, sleep = sleepSync, onRetry = () => undefined }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      rename(path, to);
      return { parked: true, from: path, to, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (error?.code === "ENOENT") return { parked: true, from: path, to: null, absent: true, attempts: attempt };
      if (attempt >= attempts) break;
      onRetry(error, attempt);
      sleep(RETRY_MS);
    }
  }
  return { parked: false, from: path, to, reason: `${String(lastError?.code ?? "rename")} ${String(lastError?.message ?? "")}`.trim() };
}

/** Remove a parked tree, retried, and never fatal: the install already succeeded at this point. */
export function removeParked({ path, attempts = REMOVAL_ATTEMPTS, remove = rmSync, sleep = sleepSync, onRetry = () => undefined }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      remove(path, { recursive: true, force: true, maxRetries: 2 });
      return { removed: true, path, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) break;
      onRetry(error, attempt);
      sleep(RETRY_MS);
    }
  }
  return { removed: false, path, reason: `${String(lastError?.code ?? "rm")} ${String(lastError?.message ?? "")}`.trim() };
}

/** Every parked tree this script left in `dir`, oldest first. */
export function listParked({ dir, prefix = PARK_PREFIX, read = readdirSync }) {
  let names = [];
  try {
    names = read(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith(prefix)).sort();
}

/**
 * Which processes are serving this checkout, by asking the operating system.
 *
 * A dev server is the user's own process, in the user's own terminal. This script does not go looking
 * for a pid by name and signal it: it asks which processes have this directory as their cwd, reports
 * them, and refuses to install over them unless it was told to stop them.
 */
export function findServingProcesses({ cwd, run = execFileSync, platform = process.platform }) {
  if (platform === "win32") return { supported: false, processes: [], reason: "the cwd lookup needs lsof; on Windows stop the dev server in its terminal yourself" };
  let output = "";
  try {
    // `-a` ANDs the filters: `-d cwd` (the cwd fd) with `+D` (the directory subtree).
    output = run("lsof", ["-nP", "-a", "-d", "cwd", "+D", cwd, "-F", "pc"], { encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    if (error?.code === "ENOENT") return { supported: false, processes: [], reason: "lsof is not installed, so this script cannot tell whether a dev server is serving this checkout" };
    // lsof exits non-zero when nothing matches, which is the answer we want.
    output = typeof error?.stdout === "string" ? error.stdout : "";
  }
  const found = new Map();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      continue;
    }
    if (line.startsWith("c") && pid > 0) {
      const dir = line.slice(1);
      if (dir === cwd || dir.startsWith(`${cwd}/`)) found.set(pid, { pid, cwd: dir });
    }
  }
  return { supported: true, processes: [...found.values()].filter((entry) => entry.pid !== process.pid), reason: null };
}

/** Stop this checkout's runtime, through the supervisor's own graceful stop. */
export async function stopRuntimeForCheckout({ cwd, keepRuntime, stop = stopRuntime, env = process.env }) {
  if (keepRuntime) return { stopped: false, skipped: true, reason: "--keep-runtime" };
  const result = await stop({ cwd, env, reason: "dependency reinstall (npm run ci:safe)" }).catch((error) => ({
    stopped: false, reason: error instanceof Error ? error.message : String(error),
  }));
  return result;
}

/** Run npm, and say which npm ran. */
export function runNpm({ cwd, npm = "npm", args = ["ci"], spawnImpl = spawn, log = (line) => process.stdout.write(`${line}\n`) }) {
  return new Promise((resolvePromise) => {
    log(`$ ${npm} ${args.join(" ")}`);
    const child = spawnImpl(npm, args, { cwd, stdio: "inherit", env: process.env });
    child.on("error", (error) => resolvePromise({ ok: false, code: null, error: error.message }));
    child.on("exit", (code, signal) => resolvePromise({ ok: code === 0, code, signal }));
  });
}

export async function reinstall(options = {}, hooks = {}) {
  const cwd = options.cwd ?? REPO_ROOT;
  const log = hooks.log ?? ((line) => process.stdout.write(`${line}\n`));
  const env = hooks.env ?? process.env;
  const report = { cwd, steps: [] };
  const step = (name, value) => {
    report.steps.push({ name, ...value });
    return value;
  };

  const lock = acquireInstallLock({
    dir: runtimeStateDir(env),
    key: runtimeKeyFor(cwd),
    ...(hooks.isAlive ? { isAlive: hooks.isAlive } : {}),
  });
  report.lock = { path: lock.path, tookOver: lock.tookOver ?? null };
  if (!lock.acquired) {
    report.blocked = lock.reason;
    return { ...report, ok: false };
  }
  if (lock.tookOver) log(`the install lock of pid ${String(lock.tookOver)} was stale and has been taken over.`);

  try {
    const runtime = await stopRuntimeForCheckout({
      cwd,
      keepRuntime: options.keepRuntime,
      env,
      ...(hooks.stopRuntime ? { stop: hooks.stopRuntime } : {}),
    });
    step("runtime", runtime.stopped
      ? { result: "stopped", detail: `pid ${String(runtime.pid ?? "?")} retired gracefully` }
      : { result: runtime.skipped ? "kept" : "none", detail: runtime.reason ?? "runtime stop reported nothing" });
    log(runtime.stopped
      ? `Pi SDK runtime: stopped (its sessions are journalled; the runtime starts again with the server).`
      : `Pi SDK runtime: ${runtime.skipped ? "left running (--keep-runtime)" : `nothing to stop (${String(runtime.reason ?? "no record")})`}`);

    const serving = (hooks.findServing ?? findServingProcesses)({ cwd, ...(hooks.runLsof ? { run: hooks.runLsof } : {}), platform: process.platform });
    report.serving = serving;
    const servers = serving.processes ?? [];
    if (servers.length > 0) {
      const list = servers.map((entry) => `pid ${String(entry.pid)}  cwd ${entry.cwd}`).join("\n  ");
      if (!options.stopServer && !options.force) {
        report.blocked = `a process is serving ${cwd}:\n  ${list}\nStop it in its terminal (Ctrl-C), or re-run with --stop-server to stop it here.`;
        log(`refusing to reinstall under a live server:\n  ${list}`);
        return { ...report, ok: false };
      }
      if (!options.stopServer) {
        log(`--force: installing under a live server; that server's lazy requires will fail until it restarts.`);
      } else {
        const kill = hooks.kill ?? ((pid, signal) => process.kill(pid, signal));
        for (const entry of servers) {
          try {
            kill(entry.pid, "SIGTERM");
            log(`stopped the dev server pid ${String(entry.pid)} (SIGTERM; its run record, if any, is its own to clean).`);
          } catch (error) {
            log(`could not stop pid ${String(entry.pid)}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await (hooks.sleep ?? sleepMs)(1_000);
      }
    } else if (!serving.supported) {
      log(`note: ${serving.reason}. Pass --force to install anyway.`);
      if (!options.force) {
        report.blocked = `this script cannot prove that no dev server is serving ${cwd}: ${serving.reason}. Pass --force to install anyway.`;
        return { ...report, ok: false };
      }
    }

    const stamp = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")}-${String(process.pid)}`;
    const nodeModules = join(cwd, "node_modules");
    const parked = [];
    const park = () => {
      const to = `${nodeModules}.${PARK_PREFIX}${stamp}${parked.length > 0 ? `.${String(parked.length + 1)}` : ""}`;
      const result = parkTree({ path: nodeModules, to, ...(hooks.rename ? { rename: hooks.rename } : {}), onRetry: (error, attempt) => log(`parking node_modules, attempt ${String(attempt)}: ${String(error?.code ?? error)}`) });
      if (result.parked && result.to) parked.push(result.to);
      return result;
    };
    const first = park();
    if (!first.parked && !first.absent) {
      report.blocked = `node_modules could not be moved aside (${first.reason}). Stop the dev server and the runtime, then plain \`npm ci\` will work too.`;
      return { ...report, ok: false };
    }
    step("park", { result: first.absent ? "absent" : "moved", detail: first.to ?? "", attempts: first.attempts });
    log(first.absent
      ? `no node_modules here: a clean install.`
      : `node_modules parked at ${String(first.to)} (one atomic rename: no in-place teardown to race).`);

    const npm = hooks.npm ?? "npm";
    let install = await (hooks.runNpm ?? runNpm)({ cwd, npm, args: ["ci", ...options.npmArgs], ...(hooks.spawn ? { spawnImpl: hooks.spawn } : {}) });
    if (!install.ok && install.error && install.error.includes("ENOTEMPTY")) {
      const again = park();
      log(`npm reported ${String(install.error)}; parked again at ${String(again.to ?? "nothing")} and retrying.`);
      install = await (hooks.runNpm ?? runNpm)({ cwd, npm, args: ["ci", ...options.npmArgs], ...(hooks.spawn ? { spawnImpl: hooks.spawn } : {}) });
    }
    step("npm ci", { result: install.ok ? "ok" : "failed", detail: install.error ?? `exit ${String(install.code)}` });
    report.ok = install.ok;
    if (!install.ok) {
      report.blocked = `npm ci exited ${String(install.code ?? install.error ?? "signal")}. The parked trees are listed below; nothing was deleted.`;
      return { ...report, parked };
    }

    if (options.sweep) {
      const leftovers = [...parked, ...listParked({ dir: cwd, ...(hooks.read ? { read: hooks.read } : {}) })];
      const swept = [];
      for (const path of new Set(leftovers)) {
        const removed = removeParked({ path, ...(hooks.rm ? { remove: hooks.rm } : {}), onRetry: (error, attempt) => log(`removing ${path}, attempt ${String(attempt)}: ${String(error?.code ?? error)}`) });
        swept.push(removed);
        if (!removed.removed) log(`left ${path} in place (${removed.reason}); delete it when nothing is using it.`);
      }
      report.swept = swept;
    } else {
      report.parked = parked;
      log(`parked trees kept (pass no --no-sweep to have them removed): ${parked.join(", ")}`);
    }

    log(`installed. The runtime is not running (this script stopped it): \`npm run dev\` starts the server and the runtime together, and the runtime reports its install fingerprint on \`npm run runtime:status\`.`);
    return report;
  } finally {
    releaseInstallLock(lock);
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const sleepMs = sleep;

const HELP = `npm run ci:safe [-- <npm args>]

Reinstall this checkout's dependencies from package-lock.json, in the state a working checkout is in:
the install lock, this checkout's runtime stopped by its own graceful stop, a refusal to install under
a live dev server, node_modules parked by one atomic rename (so npm never tears a live tree down in
place), then npm ci, then the parked trees removed.

  --stop-server   stop the dev server that is serving this checkout (SIGTERM) instead of refusing
  --force         install even so (a live server's lazy requires will fail until it restarts)
  --keep-runtime  do not stop this checkout's Pi SDK runtime
  --no-sweep      keep the parked trees instead of deleting them
  --cwd <path>    the checkout to reinstall (default: this one)
`;

// The CLI. Imported functions are what the tests drive; the process is what the user runs.
if (process.argv[1] && isDirectRun(fileURLToPath(import.meta.url), process.argv[1])) {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const report = await reinstall(options);
  if (!report.ok) {
    process.stderr.write(`${report.blocked ?? "the reinstall did not complete"}\n`);
    process.exit(2);
  }
  process.exit(0);
}

/** The entry-point test shared by the launchers: run only when executed directly. */
export function isDirectRun(modulePath, argvPath) {
  try {
    return realpathSync(resolve(modulePath)) === realpathSync(resolve(argvPath));
  } catch {
    return false;
  }
}
