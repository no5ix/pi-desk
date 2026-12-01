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
//   - The web server in that checkout dies mid-run, and the Pi SDK runtime - the daemon that owns
//     every running agent - outlives it with its dependencies deleted. A live Node process holds no
//     fd on a module it has already compiled, so it keeps answering `/health` from memory and the
//     damage shows up only at a lazy `import()`.
//
// The fix for the second one is **not** to stop the runtime. The runtime is the user's daemon: they
// run `npm ci` all the time and need their agents served through it, so this script leaves it running
// by default, and the runtime never stops itself for an install (`runtime/main.ts`, `bin/runtime.mjs`
// say the same). What makes that safe is that the install **never runs inside the tree a live process
// is using**: the new tree is built in a staging copy of the source and landed by renames, so
// `node_modules/<pkg>` keeps resolving for every lazy `import()` a running agent makes for the whole
// install. Parking the old tree *first* and installing in place is what broke that - measured with a
// real run: `npm run dev`, one prompt, five subagents, `npm run ci:safe` twice, and four subagent runs
// died on `Cannot find module .../pi-ai/dist/api/openai-completions.js`, a path that existed again the
// moment npm finished. That shape is kept behind `--in-place` for a disk-constrained machine.
//
// What this script does, in order:
//
//   1. **Lock** the checkout, so two installs cannot run in it at once. A stale lock (its pid is
//      gone) is taken over, and the takeover is printed.
//   2. **Leave the runtime running** (the default). `--stop-runtime` asks the app's own graceful
//      stop - `/shutdown`, which journals the runs, closes the listener and removes the endpoint
//      record. No signal, no unlink, and no stop on any other path.
//   3. **Find a dev server serving this checkout** by asking the operating system which processes
//      have this directory as their cwd. Refuse to install over it, and name the process, unless
//      `--stop-server` said otherwise.
//   4. **`npm ci` in a staging copy** of the source (36 MB here, under a second), then **land it**:
//      one `rename` moves the old tree to `node_modules.trash-<stamp>` and the next moves the new one
//      into `node_modules`. The outage window is two `rename` syscalls instead of the length of the
//      install, and a failed staging install never touches this checkout's `node_modules` at all.
//      `--in-place` runs the old shape (park, then `npm ci` here, retried once after another park).
//   5. **Sweep** the parked trees and the staging copies an interrupted run left behind. Removal is
//      the last step, is retried, and never fails the install. A staging copy is a full copy of the
//      checkout - 5.3 GB measured in this one - and it is not inert while it sits there: the source
//      wildcards in `tsconfig.json` read it, and its `demo/types/pi-sdk-stubs.d.ts` declares ambient
//      `declare module "@earendil-works/pi-*"` stubs. An ambient module declaration is program-global,
//      so `npm run build` type checked every real file in `app/` and `lib/` against the demo's stubs
//      and died on 123 "has no exported member" errors plus 141 implicit-`any` ones. The copy is
//      excluded from the build, the trace and git (tsconfig.json, next.config.ts, .gitignore); this
//      step is the part that gives the disk back.
//
// At the end it says what the running runtime is now serving: the tree it booted from, the new tree,
// and the one command that moves it (`npm run runtime:stop`). An install that rewrote the same
// content - `npm ci` from an unchanged lockfile - changes nothing for that runtime at all, which is
// the case `lib/runtime-install-stamp.mjs` can prove from npm's receipt bytes.
//
// Nothing here deletes a user's `node_modules.trash-*` tree from a previous run without sweeping it
// on the same rules, and nothing here runs an install in a checkout other than the one it was called
// from.

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, realpathSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readEndpointRecord, runtimeKeyFor, runtimeStateDir, stopRuntime } from "../bin/runtime.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const PARK_PREFIX = "node_modules.trash-";
const RETRY_MS = 250;
const REMOVAL_ATTEMPTS = 3;

/**
 * `--stop-runtime`, `--stop-server`, `--in-place`, `--force`, `--no-sweep`, `--cwd <path>`,
 * `-- <npm args>`.
 *
 * npm 11 swallows a flag written without the `--` separator: `npm run ci:safe --stop-runtime` is
 * parsed as an *npm* config (`npm warn Unknown cli config "--stop-runtime"`), the banner prints
 * `node scripts/reinstall-deps.mjs` with nothing after it, and the script runs with no arguments -
 * measured on the user's own transcript, where the flag they typed made the opposite thing happen.
 * npm exports the swallowed flag as `npm_config_stop_runtime`, so every flag is read from there too,
 * and `formatOptions` prints what the run decided, in its first line, where a lost flag is visible.
 *
 * `--keep-runtime` is accepted and is a no-op: keeping the runtime is the default now. Old muscle
 * memory must never again mean "stop my daemon".
 */
export function parseArgs(argv, env = process.env) {
  const options = { stopRuntime: false, stopServer: false, force: false, sweep: true, keepRuntimeFlag: false, inPlace: false, npmArgs: [], cwd: process.cwd(), help: false, sources: {} };
  const from = (name, value) => { options.sources[name] = value; return value; };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      options.npmArgs = argv.slice(i + 1);
      break;
    } else if (token === "--stop-runtime") { options.stopRuntime = true; from("stopRuntime", "argv"); }
    else if (token === "--stop-server") { options.stopServer = true; from("stopServer", "argv"); }
    else if (token === "--force") { options.force = true; from("force", "argv"); }
    else if (token === "--no-sweep") { options.sweep = false; from("sweep", "argv"); }
    else if (token === "--in-place") { options.inPlace = true; from("install", "argv (--in-place)"); }
    else if (token === "--staged") { options.inPlace = false; from("install", "argv (--staged)"); }
    else if (token === "--keep-runtime") { options.keepRuntimeFlag = true; from("stopRuntime", "argv (--keep-runtime, now the default)"); }
    else if (token === "--cwd") { options.cwd = resolve(argv[++i] ?? "."); from("cwd", "argv"); }
    else if (token === "--help" || token === "-h") options.help = true;
    else options.npmArgs.push(token);
  }
  applyNpmConfigFlags(options, env);
  return options;
}

/** npm's own record of a flag it swallowed: `npm run ci:safe --force` arrives as `npm_config_force`. */
function npmConfigFlag(env, name) {
  const value = env?.[`npm_config_${name}`];
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return null;
  if (["true", "1", "yes"].includes(normalized)) return true;
  if (["false", "0", "no"].includes(normalized)) return false;
  return value;
}

/**
 * Fill in the flags npm swallowed, without ever overriding an explicit argv flag.
 *
 * Only the flags this script owns are read. `npm_config_force` in particular is *not* an npm flag
 * worth guessing at, and reading it means an install that deletes a tree never gets a silent
 * "install under a live server" from a config file written for something else - so `force` is taken
 * from npm's record only under its own name.
 */
export function applyNpmConfigFlags(options, env = process.env) {
  const read = (name) => npmConfigFlag(env, name);
  if (!options.sources.stopRuntime) {
    const stopRuntimeFlag = read("stop_runtime");
    if (stopRuntimeFlag === true) { options.stopRuntime = true; options.sources.stopRuntime = "npm_config_stop_runtime"; }
    if (read("keep_runtime") === true) { options.keepRuntimeFlag = true; options.sources.stopRuntime = "npm_config_keep_runtime (--keep-runtime, now the default)"; }
  }
  if (!options.sources.stopServer && read("stop_server") === true) { options.stopServer = true; options.sources.stopServer = "npm_config_stop_server"; }
  if (!options.sources.force && read("ci_safe_force") === true) { options.force = true; options.sources.force = "npm_config_ci_safe_force"; }
  if (!options.sources.sweep && read("no_sweep") === true) { options.sweep = false; options.sources.sweep = "npm_config_no_sweep"; }
  if (!options.sources.install) {
    // npm's record of `npm run ci:safe --in-place`, which is how a flag that never reached argv still
    // picks the install shape. `--staged` is the reverse spelling of the default.
    if (read("in_place") === true) { options.inPlace = true; options.sources.install = "npm_config_in_place"; }
    else if (read("staged") === true) { options.inPlace = false; options.sources.install = "npm_config_staged"; }
  }
  if (!options.sources.cwd) {
    const cwd = read("cwd");
    if (typeof cwd === "string" && cwd.startsWith("/")) { options.cwd = resolve(cwd); options.sources.cwd = "npm_config_cwd"; }
  }
  return options;
}

/** The run's first line: what the flags decided, so a flag npm swallowed cannot pass unnoticed. */
export function formatOptions(options) {
  const where = (name) => (options.sources?.[name] && !String(options.sources[name]).startsWith("argv")) ? ` [from ${options.sources[name]}]` : "";
  return `options: runtime=${options.stopRuntime ? "stop (--stop-runtime)" : "keep running (default)"}${where("stopRuntime")}`
    + ` · install=${options.inPlace ? "in-place (--in-place)" : "staged (npm ci in a staging copy, landed by renames)"}${where("install")}`
    + ` · server=${options.stopServer ? "stop (--stop-server)" : "keep running"}${where("stopServer")}`
    + ` · force=${options.force ? "on (--force)" : "off"}${where("force")}`
    + ` · sweep=${options.sweep ? "on" : "off (--no-sweep)"}${where("sweep")}`;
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

/**
 * The staging tree's name prefix: a sibling of `node_modules`, so it is on the same filesystem and
 * `rename` can land it, and the whole name is the prefix so an interrupted run's copy is easy to spot.
 */
export const STAGING_PREFIX = "node_modules.staging-";

/** What a staged install copies: the source the install lifecycle scripts read, not the trees. */
export function stagedInstallSourceEntries(name) {
  return name !== "node_modules"
    && name !== ".git"
    && name !== ".next"
    && name !== ".next-desktop"
    && !name.startsWith(PARK_PREFIX)
    && !name.startsWith(STAGING_PREFIX);
}

/**
 * Copy the checkout's source into `to` so `npm ci` can run there. The lifecycle scripts are the
 * reason: this project's `postinstall` runs `node bin/prepare-terminal.js`, which resolves `node-pty`
 * relative to itself, so a staging dir holding only `package.json` fails on the missing `bin/` and
 * would patch nothing. Symlinks are preserved, and the trees that are not source (`node_modules` and
 * its parked/staging siblings, the build output, `.git`) are skipped.
 */
export function stageSourceTree({ cwd, to, copy = cpSync, list = readdirSync, filter = stagedInstallSourceEntries }) {
  mkdirSync(to, { recursive: true });
  const copied = [];
  for (const name of list(cwd)) {
    if (!filter(name)) {
      continue;
    }
    copy(join(cwd, name), join(to, name), { recursive: true, preserveSymlinks: true, force: true, errorOnExist: false });
    copied.push(name);
  }
  return { to, copied };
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

/** Every staging copy this script left in `dir`, oldest first. */
export function listStagingTrees({ dir, prefix = STAGING_PREFIX, read = readdirSync }) {
  let names = [];
  try {
    names = read(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith(prefix)).sort();
}

/**
 * Remove the staging copies in `dir`, retried, and never fatal.
 *
 * Only a run that holds the install lock may call this: it is the proof that no install is writing a
 * staging copy right now. The copy a run is about to make carries that run's own stamp and is made
 * after this step, so every copy found here belongs to an earlier run that stopped before its own
 * removal - the shape `npm ci` in the staging tree leaves when it fails, and the shape a killed run
 * leaves at any point.
 */
export function sweepStagingTrees({ dir, read, remove, onRetry = () => undefined }) {
  const names = listStagingTrees({ dir, ...(read ? { read } : {}) });
  const results = [];
  for (const name of names) {
    results.push(removeParked({
      path: join(dir, name),
      ...(remove ? { remove } : {}),
      ...(onRetry ? { onRetry } : {}),
    }));
  }
  return results;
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

/**
 * This checkout's runtime, by the default the user asked for: **left running.**
 *
 * The runtime serves their agents across `npm ci`, so not stopping it is the rule, and `--stop-runtime`
 * is the opt-in that asks for the app's own graceful stop (`/shutdown`: the runs are journalled, the
 * listener closes, the endpoint record is removed by the runtime itself). No signal, no unlink.
 */
export async function stopRuntimeForCheckout({ cwd, stopRuntime: stopRequested = false, stop = stopRuntime, env = process.env }) {
  if (!stopRequested) {
    const record = readEndpointRecord(cwd, env);
    return {
      stopped: false,
      skipped: true,
      pid: record?.pid ?? null,
      reason: record
        ? `left running (pid ${String(record.pid)}): the runtime is the user's daemon, and an install does not stop it - pass --stop-runtime to move it to the new tree`
        : "nothing to stop (no runtime endpoint record for this checkout): --stop-runtime would have nothing to stop",
    };
  }
  const result = await stop({ cwd, env, reason: "dependency reinstall (npm run ci:safe --stop-runtime)" }).catch((error) => ({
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
  // The injected directory reader, spread into every tree listing so a test can stage a checkout whose
  // trees are only in its own record.
  const readTrees = hooks.read ? { read: hooks.read } : {};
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
    log(formatOptions(options));
    if (options.keepRuntimeFlag) {
      log(`note: --keep-runtime is the default now, so it does nothing. Pass --stop-runtime to stop the runtime.`);
    }

    // A staging copy from an earlier run is a full copy of this checkout (5.3 GB measured) sitting next
    // to the real source, and nothing else ever takes it away: the run that made it stopped before its
    // own removal. The lock above is the proof that no install is writing one right now, and this run's
    // copy is made after this step under this run's own stamp, so everything found here is stale.
    if (options.sweep) {
      const stale = sweepStagingTrees({
        dir: cwd,
        ...readTrees,
        ...(hooks.rm ? { remove: hooks.rm } : {}),
        onRetry: (error, attempt) => log(`removing a staging copy from an earlier run, attempt ${String(attempt)}: ${String(error?.code ?? error)}`),
      });
      if (stale.length > 0) {
        report.staleStagingTrees = stale;
        const gone = stale.filter((entry) => entry.removed);
        const stuck = stale.filter((entry) => !entry.removed);
        if (gone.length > 0) log(`removed ${String(gone.length)} staging copy from an earlier run: ${gone.map((entry) => entry.path).join(", ")}`);
        for (const entry of stuck) log(`left ${entry.path} in place (${String(entry.reason)}); delete it when nothing is using it.`);
      }
    }
    const runtime = await stopRuntimeForCheckout({
      cwd,
      stopRuntime: options.stopRuntime,
      env,
      ...(hooks.stopRuntime ? { stop: hooks.stopRuntime } : {}),
    });
    step("runtime", runtime.stopped
      ? { result: "stopped", detail: `pid ${String(runtime.pid ?? "?")} retired gracefully (--stop-runtime)` }
      : { result: runtime.skipped ? "kept" : "none", detail: runtime.reason ?? "runtime stop reported nothing" });
    log(runtime.stopped
      ? `Pi SDK runtime: stopped (--stop-runtime); its sessions are journalled, and the next start boots from the new tree.`
      : `Pi SDK runtime: ${runtime.skipped ? `left running${runtime.pid ? ` (pid ${String(runtime.pid)})` : ""} - it keeps serving the tree it booted from; \`npm run runtime:stop\` moves it to the new tree` : `nothing to stop (${String(runtime.reason ?? "no record")})`}`);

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
      // `node_modules.trash-<stamp>`, as a sibling of `node_modules`. The prefix is the whole name,
      // so `listParked` finds a tree an interrupted run left behind; an earlier shape of this line
      // appended the prefix to `node_modules.` and produced `node_modules.node_modules.trash-…`,
      // which the sweep only ever cleaned by remembering the exact path it had just made.
      const to = join(cwd, `${PARK_PREFIX}${stamp}${parked.length > 0 ? `.${String(parked.length + 1)}` : ""}`);
      const result = parkTree({ path: nodeModules, to, ...(hooks.rename ? { rename: hooks.rename } : {}), onRetry: (error, attempt) => log(`parking node_modules, attempt ${String(attempt)}: ${String(error?.code ?? error)}`) });
      if (result.parked && result.to) parked.push(result.to);
      return result;
    };
    const npm = hooks.npm ?? "npm";
    const npmCi = (at) => (hooks.runNpm ?? runNpm)({ cwd: at, npm, args: ["ci", ...options.npmArgs], ...(hooks.spawn ? { spawnImpl: hooks.spawn } : {}) });
    const sweep = () => {
      if (options.sweep) {
        // `listParked` answers names; `parked` holds paths. `rmSync` with `force: true` shrugs at a path
        // that does not exist, so feeding it bare names "succeeds" and leaves the real tree in the
        // checkout forever - which is what a tree from an interrupted run used to do.
        const leftovers = [
          ...parked,
          ...listParked({ dir: cwd, ...readTrees }).map((name) => join(cwd, name)),
          ...listStagingTrees({ dir: cwd, ...readTrees }).map((name) => join(cwd, name)),
        ];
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
    };

    if (!options.inPlace) {
      // Build the new tree where nothing is running, then land it. A live Node process holds no fd on a
      // module it already compiled and resolves a later `import()` against `node_modules/<pkg>` by path,
      // so the install must never empty that path: staged, a running agent's lazy import meets its own
      // tree for every second of the install, and the swap is two renames. A staging failure is also the
      // safe shape - `node_modules` was never moved, so the checkout keeps working.
      const staging = join(cwd, `${STAGING_PREFIX}${stamp}`);
      const newTree = join(staging, "node_modules");
      report.staged = { staging, inPlace: false };
      try {
        const stagedSource = stageSourceTree({ cwd, to: staging, ...(hooks.copy ? { copy: hooks.copy } : {}), ...(hooks.list ? { list: hooks.list } : {}) });
        step("stage", { result: "ok", detail: `${String(stagedSource.copied.length)} source entries → ${staging}` });
        let stagedInstall = await npmCi(staging);
        if (stagedInstall.ok && !existsSync(join(newTree, ".package-lock.json"))) {
          stagedInstall = { ok: false, code: null, error: "the staged install produced no node_modules/.package-lock.json" };
        }
        step("npm ci (staged)", { result: stagedInstall.ok ? "ok" : "failed", detail: stagedInstall.error ?? `exit ${String(stagedInstall.code)}` });
        if (!stagedInstall.ok) {
          report.ok = false;
          report.blocked = `npm ci failed in the staging tree: ${String(stagedInstall.code ?? stagedInstall.error ?? "signal")}. This checkout's node_modules was never moved, so it still works; the staging copy is at ${staging} - read it, then delete it.`;
          log(report.blocked);
          return report;
        }

        const moved = park();
        if (!moved.parked && !moved.absent) {
          report.blocked = `node_modules could not be moved aside to land the staged tree (${moved.reason}). Nothing was deleted: the current tree is still in place and the new one is at ${newTree}.`;
          return { ...report, ok: false };
        }
        step("swap", { result: "landed", detail: `${newTree} → ${nodeModules}`, attempts: moved.attempts, parked: moved.to ?? null });
        const swap = hooks.swap ?? renameSync;
        try {
          swap(newTree, nodeModules);
        } catch (error) {
          const reason = String(error?.code ?? error?.message ?? error);
          let restored = false;
          if (moved.to) {
            try {
              swap(moved.to, nodeModules);
              restored = true;
            } catch {
              restored = false;
            }
          }
          report.ok = false;
          report.blocked = `the staged tree could not be landed (${reason}); ${restored ? "the previous node_modules is back in place" : `the previous tree is parked at ${String(moved.to)}`}. Delete ${staging} when done.`;
          return report;
        }

        removeParked({ path: staging, ...(hooks.rm ? { remove: hooks.rm } : {}), onRetry: (error, attempt) => log(`removing the staging copy, attempt ${String(attempt)}: ${String(error?.code ?? error)}`) });
        report.ok = true;
        report.staged = { staging, inPlace: false, landed: true };
        sweep();
        log(runtime.stopped
          ? `installed. The runtime was stopped (--stop-runtime): \`npm run dev\` starts a runtime that boots from the new tree.`
          : `${runtime.skipped && runtime.pid
            ? `installed. The runtime kept running (pid ${String(runtime.pid)}) and kept serving the tree it booted from: the new tree was built in a staging copy and landed by rename, so no lazy import in a running agent met a missing path. \`npm run runtime:stop\` moves the daemon to the new tree when you want it there.`
            : `installed. No runtime was running, so \`npm run dev\` starts one from the new tree.`}`);
        return report;
      } catch (error) {
        const reason = String(error?.code ?? error?.message ?? error);
        log(`staged install unavailable (${reason}); falling back to the in-place install (park, then \`npm ci\` here).`);
        report.staged = { staging, inPlace: true, fellBack: true, reason };
        rmSync(staging, { recursive: true, force: true });
      }
    }

    // In-place: park `node_modules`, then `npm ci` in this checkout. This is the shape that leaves the
    // path a live process resolves through missing for the length of the install, so it is opt-in.
    const first = park();
    if (!first.parked && !first.absent) {
      report.blocked = `node_modules could not be moved aside (${first.reason}). Stop the dev server, then plain \`npm ci\` will work too; the runtime needs no stop.`;
      return { ...report, ok: false };
    }
    step("park", { result: first.absent ? "absent" : "moved", detail: first.to ?? "", attempts: first.attempts });
    log(first.absent
      ? `no node_modules here: a clean install.`
      : `node_modules parked at ${String(first.to)} (one atomic rename: no in-place teardown to race).`);

    let install = await npmCi(cwd);
    if (!install.ok && install.error && install.error.includes("ENOTEMPTY")) {
      const again = park();
      log(`npm reported ${String(install.error)}; parked again at ${String(again.to ?? "nothing")} and retrying.`);
      install = await npmCi(cwd);
    }
    step("npm ci", { result: install.ok ? "ok" : "failed", detail: install.error ?? `exit ${String(install.code)}` });
    report.ok = install.ok;
    if (!install.ok) {
      report.blocked = `npm ci exited ${String(install.code ?? install.error ?? "signal")}. The parked trees are listed below; nothing was deleted.`;
      return { ...report, parked };
    }

    sweep();

    log(runtime.stopped
      ? `installed. The runtime was stopped (--stop-runtime): \`npm run dev\` starts a runtime that boots from the new tree.`
      : `${runtime.skipped && runtime.pid
        ? `installed. The runtime kept running (pid ${String(runtime.pid)}): it serves the tree it booted from. \`npm run runtime:stop\` moves it to the new tree; an install that changed nothing in the lockfile needs no restart at all.`
        : `installed. No runtime was running, so \`npm run dev\` starts one from the new tree.`}`);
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

Reinstall this checkout's dependencies from package-lock.json, in the state a working checkout is
really in: the install lock, the runtime left running, a refusal to install under a live dev server,
\`npm ci\` in a staging copy of the source, the new tree landed by renames, then the parked trees
removed.

The Pi SDK runtime is NOT stopped by default. It is the daemon that serves the user's agents: it
outlives every install, and nothing - not this script, not a web restart, not the runtime's own
install guard - stops it. An install that rewrote the same content changes nothing for it; an install
that really changed the tree is reported, and moving the daemon to the new tree is a user command.

The install never runs inside the tree a live process is using. A running Node process holds no fd on a
module it has already compiled and resolves a later \`import()\` against \`node_modules/<pkg>\` by path:
build the new tree in a staging copy and land it with two renames, and every lazy import in a running
agent keeps resolving in its own tree for the whole install. Park the old tree first and install in
place and that path is missing for the length of the install - that is the shape behind --in-place.

  --stop-runtime  stop this checkout's runtime (its own graceful stop) so the next start boots from
                  the new tree. Without it the runtime keeps serving the tree it booted from.
  --stop-server   stop the dev server that is serving this checkout (SIGTERM) instead of refusing
  --in-place      the old shape: park node_modules, then npm ci in this checkout. Only for a machine
                  without room for a second tree (node_modules is ~1 GB here, a staged install peaks
                  near three trees)
  --staged        spell out the default
  --force         install even under a live server (its lazy requires will fail until it restarts)
  --no-sweep      keep the parked trees instead of deleting them
  --cwd <path>    the checkout to reinstall (default: this one)
  --keep-runtime  accepted, and a no-op: keeping the runtime is the default now

npm passes arguments to this script only after a separator, and swallows a flag written without one
(npm 11: \`npm warn Unknown cli config "--stop-runtime"\`, and the script runs flag-less). So write:

  npm run ci:safe -- --stop-runtime
  npm run ci:safe -- --stop-server -- --no-audit

As a fallback the flags are also read from npm's own record of a swallowed flag
(npm_config_stop_runtime, npm_config_stop_server, npm_config_no_sweep, npm_config_cwd,
npm_config_in_place); --force is argv-only, because npm already owns \`force\`. The first line of a run
prints the resolved options.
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
