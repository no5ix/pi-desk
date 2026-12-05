// The V8 heap ceiling of the pi-web server, for every way of running it.
//
// `next dev` forks the real server as a child and, when nothing else set a heap
// ceiling, gives it HALF OF PHYSICAL RAM (node_modules/next/dist/cli/next-dev.js
// reads `getMaxOldSpaceSize()` from NODE_OPTIONS and falls back to
// `totalmem() * 0.5`). On a 128 GB machine that is a 65 536 MB heap: V8 has no
// reason to compact, so the heap walks up to whatever the workload touched —
// measured 18.6 GB peak / 10.6 GB steady while a few agent sessions ran — and
// macOS never gets those pages back, so the number stays there after every
// session has finished.
//
// The server holds every loaded session's full transcript in the heap, so an
// explicit ceiling is what turns "unbounded" into "GC at a budget". It is the
// load-bearing half of the memory fix; releasing sessions (lib/idle-session-cap.ts,
// lib/rpc-manager.ts) only pays off under one.
//
// Dev gets the larger budget: a dev session browses large transcripts, runs
// subagents, and Turbopack lives in the same process. Production gets a smaller
// one, because the caches are already byte-capped (lib/session-reader.ts's
// SessionManager cache caps 256 MiB of transcripts, lib/idle-session-cap.ts caps
// 64 MiB of idle wrappers) and a lower ceiling makes V8 return pages.
//
// `next start` runs the server in the process the CLI launched, and the desktop
// sidecar requires the server in-process, so this is written into NODE_OPTIONS
// (the one place a forked child inherits and Next itself honours) rather than
// into a child's execArgv.
//
// The same number is asserted for every entry point by
// scripts/server-flags.test.mjs, the way scripts/prod-server-flags.test.mjs
// pins --keepAliveTimeout.

const DEFAULT_DEV_MAX_OLD_SPACE_MB = 2048;
const DEFAULT_PROD_MAX_OLD_SPACE_MB = 1536;
// Below this the server cannot hold one large transcript, and V8 spends its
// time collecting. Above 64 GiB the flag stops being a budget at all.
const MIN_MAX_OLD_SPACE_MB = 512;
const MAX_MAX_OLD_SPACE_MB = 64 * 1024;
// `PI_WEB_MAX_OLD_SPACE_SIZE=0` (or `off`/`none`): pass nothing, so Next's and
// V8's own defaults apply. Kept for anyone measuring with the default ceiling.
const DISABLED_VALUES = new Set(["0", "off", "none", "default"]);
// The pressure valve's target: the server's *managed* memory (heap + the external
// stores bound to JS), not RSS. The budget is what `callPruners` releases toward,
// so it is the number that decides how hard the valve works and how often.
const DEFAULT_DEV_MEMORY_BUDGET_MB = 1024;
const DEFAULT_PROD_MEMORY_BUDGET_MB = 768;
/**
 * In dev, the budget as a fraction of the dev heap ceiling.
 *
 * It used to be the ceiling itself, which made the valve's primary trigger
 * unreachable: `heapUsed` is under `--max-old-space-size` by definition, so
 * `managed = heap + external` crossed the budget only when external stores grew
 * past the headroom V8 leaves above the heap — and a dev soak measured exactly
 * that: 3.8 GB RSS, 558 MB heap against a 902 MB commit, 307 MB external, 184 MB
 * of ArrayBuffers, and `pressure: none` at every sample. The dev valve, the one
 * that protects the machine the agent is working on, never fired.
 *
 * Below the ceiling on purpose, so managed growth is caught while the heap can
 * still be released — a valve that fires at the ceiling fires when V8 is about to
 * stop the world for itself. Measured with the ceiling at 2048 MB, this gives
 * 1434 MB: above the 745 MB a loaded dev server settles at, below the 1261 MB a
 * soak's SSE phase peaked at.
 */
const DEFAULT_DEV_MEMORY_BUDGET_RATIO = 0.7;

/** The heap ceiling in MB for a mode, 0 when the flag is switched off. */
function maxOldSpaceMb(mode, env = process.env) {
  const fallback = mode === "dev" ? DEFAULT_DEV_MAX_OLD_SPACE_MB : DEFAULT_PROD_MAX_OLD_SPACE_MB;
  const raw = (env.PI_WEB_MAX_OLD_SPACE_SIZE ?? "").trim();
  if (raw === "") return fallback;
  if (DISABLED_VALUES.has(raw.toLowerCase())) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`[pi-web] invalid PI_WEB_MAX_OLD_SPACE_SIZE "${raw}", using ${fallback} MB`);
    return fallback;
  }
  const clamped = Math.min(MAX_MAX_OLD_SPACE_MB, Math.max(MIN_MAX_OLD_SPACE_MB, Math.round(parsed)));
  if (clamped !== Math.round(parsed)) {
    console.warn(`[pi-web] PI_WEB_MAX_OLD_SPACE_SIZE ${parsed} MB clamped to ${clamped} MB`);
  }
  return clamped;
}

/** Whether NODE_OPTIONS already sets a heap ceiling, in either spelling. */
function hasMaxOldSpaceOption(nodeOptions) {
  return /--max[-_]old[-_]space[-_]size(=|\s)/.test(nodeOptions);
}

/**
 * NODE_OPTIONS with the heap ceiling appended. An existing `--max-old-space-size`
 * (a shell's own NODE_OPTIONS, or a debugger wrapper) always wins: two values
 * for one flag make Node refuse to start, and the operator's explicit number is
 * the one to keep.
 */
function nodeOptionsWithServerMemory(env = process.env, mode = "start") {
  const current = env.NODE_OPTIONS ?? "";
  const mb = maxOldSpaceMb(mode, env);
  if (mb === 0 || hasMaxOldSpaceOption(current)) return current;
  return current ? `${current} --max-old-space-size=${mb}` : `--max-old-space-size=${mb}`;
}

/**
 * The default pressure budget in MB for a mode (lib/server-memory.ts's `budgetBytes`).
 *
 * Production has an explicit number, because the published app runs on machines of
 * unknown size and a fixed target is the one that can be written in a report. Dev
 * derives its target from the heap ceiling, which is a fraction of it
 * (`DEFAULT_DEV_MEMORY_BUDGET_RATIO`) — see that constant for the measurement that
 * made a budget equal to the ceiling a dead trigger. Both are floors/clamped, so an
 * operator who caps the heap (`PI_WEB_MAX_OLD_SPACE_SIZE=512`, the smallest the
 * server may run) never gets a budget above the ceiling it runs under, and a tiny
 * ceiling never yields a budget so low the valve runs continuously.
 */
function defaultMemoryBudgetMb(mode, env = process.env) {
  if (mode === "dev") {
    const ceiling = maxOldSpaceMb("dev", env);
    if (ceiling <= 0) return DEFAULT_DEV_MEMORY_BUDGET_MB;
    return Math.max(MIN_MAX_OLD_SPACE_MB, Math.min(ceiling, Math.round(ceiling * DEFAULT_DEV_MEMORY_BUDGET_RATIO)));
  }
  return DEFAULT_PROD_MEMORY_BUDGET_MB;
}

/** The default for the mode this process is in, read from the environment. */
function defaultMemoryBudgetForMode(mode) {
  return defaultMemoryBudgetMb(mode, process.env);
}

/**
 * Apply the ceiling to a spawn env in place and return it. Every launcher that
 * starts the server calls this, so no entry point runs without a ceiling.
 */
/**
 * `--expose-gc`, appended when the operator asked for it (`PI_WEB_EXPOSE_GC=1`).
 *
 * Opt-in, not a default, and the reason is the cost. With the flag `global.gc()`
 * exists and the pressure valve's last step becomes a full main-thread
 * stop-the-world collection on a heap of up to the ceiling: on a server that
 * answers an interactive page and streams events to open tabs, that is a pause
 * paid inside the request that asked for pressure, and the valve runs on a
 * trigger the workload itself creates. Without it the prunes still drop the
 * stores — the bytes become unreachable, and V8 commits the pages back at its own
 * next collection, which is the cheaper moment to pay. The flag is what makes
 * `?memory=1&gc=1` and `?pressure=1` measurable in a leak investigation, which is
 * exactly when a collection is worth paying for. The measured case for it: a soak
 * run with `gcAvailable: false` printed `collected` identical to `settled`
 * (307 MB external, 184 MB arrayBuffers, nothing handed back), so the flag is how
 * the gap between "unreachable" and "uncommitted" is seen at all.
 */
function exposeGcOption(env = process.env) {
  const raw = (env.PI_WEB_EXPOSE_GC ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" ? "--expose-gc" : "";
}

function applyServerMemoryEnv(env = process.env, mode = "start") {
  const nodeOptions = nodeOptionsWithServerMemory(env, mode);
  const gc = exposeGcOption(env);
  const merged = gc && !/(^|\s)--expose-gc(\s|$)/.test(nodeOptions)
    ? (nodeOptions ? `${nodeOptions} ${gc}` : gc)
    : nodeOptions;
  if (merged) env.NODE_OPTIONS = merged;
  return env;
}

/**
 * Dev-only session defaults, applied to a dev server's env when the operator
 * set nothing. A dev process is opened for hours at a time and browsed, and the
 * production defaults (a wrapper stays warm ten minutes to make switching back
 * instant; MCP servers idle out after ten minutes) are tuned for a server that
 * restarts. Under a capped heap they pin transcripts that are no longer looked
 * at, so dev releases them minutes after the page leaves.
 */
const DEV_ENV_DEFAULTS = {
  PI_WEB_IDLE_TIMEOUT_MS: "120000",
  PI_WEB_MCP_IDLE_MS: "120000",
  // The budget is the server's *managed* memory — the V8 heap plus the external
  // stores bound to JS, what releasing and collecting can act on — and not RSS.
  // RSS counts the read-only library mappings (the dyld shared cache, resident)
  // and Turbopack's mmap'd module graph, so a budget built on it had a healthy
  // dev server over budget from its first minute: measured 2.9 GB of RSS against
  // 0.55 GB of heap and external stores, and a valve releasing 1 MB a minute.
  // Derived from the heap ceiling, deliberately below it: a budget equal to the
  // ceiling made the valve's trigger unreachable, and the dev soak measured
  // `pressure: none` at every sample of a 3.8 GB server (bin/server-flags.js's
  // DEFAULT_DEV_MEMORY_BUDGET_RATIO).
  PI_WEB_MEMORY_BUDGET_MB: String(defaultMemoryBudgetForMode("dev")),
};

function applyDevEnvDefaults(env = process.env) {
  for (const [key, value] of Object.entries(DEV_ENV_DEFAULTS)) {
    if (env[key] === undefined || String(env[key]).trim() === "") env[key] = value;
  }
  return env;
}

module.exports = {
  DEFAULT_DEV_MAX_OLD_SPACE_MB,
  DEFAULT_DEV_MEMORY_BUDGET_MB,
  DEFAULT_DEV_MEMORY_BUDGET_RATIO,
  DEFAULT_PROD_MAX_OLD_SPACE_MB,
  DEFAULT_PROD_MEMORY_BUDGET_MB,
  DEV_ENV_DEFAULTS,
  MAX_MAX_OLD_SPACE_MB,
  MIN_MAX_OLD_SPACE_MB,
  applyDevEnvDefaults,
  applyServerMemoryEnv,
  defaultMemoryBudgetMb,
  exposeGcOption,
  hasMaxOldSpaceOption,
  maxOldSpaceMb,
  nodeOptionsWithServerMemory,
};
