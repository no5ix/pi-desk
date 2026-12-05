"use strict";
// Keeping one process supervised, across the exits that are a restart and the
// ones are not.
//
// Every launcher (`scripts/dev-server.mjs`, `scripts/web-dev.mjs`,
// `scripts/start-server.mjs`, `scripts/lan-server.mjs`, `bin/pi-web.js`)
// spawns Next as a child and this file is the whole supervision policy. It grew
// out of two complaints, in this order:
//
//  1. `next dev` restarts *itself* on a heap threshold — `process.exit(77)`
//     after a request, from `next/dist/server/lib/start-server.js`'s request
//     listener — and `next dev`'s CLI respawns the server child. The app's
//     session registry and every running agent live in that child, so the
//     restart ended the agents. The policy switch that turns Next's own monitor
//     off is set in `next.config.ts` (`experimental.devMemoryThresholdRestart:
//     false`) and pinned by `lib/dev-memory-restart.test.mjs`.
//  2. With that switch off, a restart the user asked for (a config edit, a
//     `next.config.ts` change, Next's own "restart to apply") used to take the
//     *launcher* down with the child: `wireChildProcessLifecycle` propagated
//     every exit code, so `npm run dev` ended and the terminal's process group
//     went with it. A restart of the UI server is not a reason to stop
//     supervising it, and an operator who starts the app from a terminal
//     expects the supervisor to outlive the server.
//
// So the policy distinguishes four exits, by name:
//
//   - a shutdown the operator asked for (SIGINT/SIGTERM reached the launcher):
//     forward it, give the child a grace window, force-kill past it, and exit
//     with the conventional status. Quiet: ctrl+c is not an incident.
//   - a restart Next asked for (exit code 77, `RESTART_EXIT_CODE`): start a new
//     child, up to a bounded rate. Running agents are not protected here —
//     nothing in this process can protect another process's memory — they are
//     protected by Next no longer asking (the switch above). The journal
//     (`lib/agent-runtime-state.ts`) records what a restart interrupted.
//   - a crash (any other exit, or a signal), when the launcher opted in with
//     `crashRestart`: start a new child after an escalating delay, up to a bound,
//     and name what the exit looks like. The Pi SDK runtime is a separate detached
//     process and a web restart leaves its sessions, running generations, MCP
//     children and background tasks running, so an overnight heap OOM becomes a UI
//     that returns in seconds instead of an app that stays dead until a person
//     wakes up. The bound is the point: past its budget the launcher stops, with
//     the reason printed, because a restart loop hides the crash it loops on.
//   - a crash with no opt-in: report it with the reason and propagate the exit. A
//     launcher that has not verified that a restart costs its child nothing keeps
//     exactly the behaviour it has always had.
//
// The rate limits are the part that keeps this honest: a storm that outlives its
// window means the child cannot start (or cannot stay up), and the launcher must
// say so and stop rather than spin.

/** Next's `RESTART_EXIT_CODE` (`next/dist/server/lib/utils.js`). */
const NEXT_RESTART_EXIT_CODE = 77;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("node:os");

const forwardedSignals = ["SIGINT", "SIGTERM"];
const shutdownTimeoutMs = 5_000;
/** Restart requests this frequent mean the child cannot start at all. */
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 10 * 60_000;

/**
 * A crashed Next server is restarted, with a backoff and its own budget.
 *
 * This is a deliberate change from "a crash is never restarted", and the runtime
 * split is what makes the new policy the right one. The launcher's child is the
 * **web** process; the sessions, the running generations, the MCP children, the
 * background tasks and the subagents live in the detached Pi SDK runtime, which
 * this launcher does not own and a Next restart does not touch. The reason a crash
 * used to be terminal was that a restart was assumed to destroy agent work —
 * `runtime/host.ts` and the launchers' "Next restarts do not stop it" line are what
 * says it no longer does. So the overnight case — the heap ceiling reached at 3 a.m.
 * while nobody is looking — should leave a UI that comes back in two seconds, not a
 * terminal with a dead app until somebody wakes up.
 *
 * What is *not* safe is restarting without a bound, so a crash has its own budget
 * (six in thirty minutes, against five in ten for Next's own restart request —
 * a crash is worse news and gets a longer window to prove it is not a loop) and an
 * escalating delay, and the launcher says what it thinks the exit was:
 *
 *   `SIGABRT`  the shape of a V8 "JavaScript heap out of memory" abort
 *   `SIGKILL`  killed from outside — the system's out-of-memory killer, or a `kill -9`.
 *              A killed process cannot report itself, and no handler inside it runs:
 *              the only witness is this supervisor, which is why the labelling, the
 *              backoff and the memory heartbeat all live here and not in the child.
 *   code 1     an uncaught exception or a fatal Node error
 *
 * and it prints the child's last memory sample (the heartbeat file the sampler
 * writes) with it, because after an OOM the last number the process knew is the
 * first number an investigation needs.
 */
const DEFAULT_MAX_CRASH_RESTARTS = 6;
const DEFAULT_CRASH_WINDOW_MS = 30 * 60_000;
/** The delay before the nth crash restart, escalating; the last entry is the cap. */
const DEFAULT_CRASH_BACKOFF_MS = [1_000, 3_000, 10_000, 30_000, 60_000];

/**
 * What an exit most likely was, in the operator's words. Named from the signal and
 * the code the supervisor can see, and never from anything the child reported: the
 * child is gone, which is the whole reason this file exists.
 */
function describeChildExit(code, signal) {
  if (signal === "SIGKILL") {
    return "killed from outside (the system's out-of-memory killer, or a `kill -9`): a SIGKILLed process runs no handler, so this supervisor is the only witness";
  }
  if (signal === "SIGABRT") {
    return "an abort — the shape of a V8 heap OOM (`FATAL ERROR: Reached heap limit`) or a native abort";
  }
  if (signal === "SIGSEGV" || signal === "SIGBUS" || signal === "SIGILL") {
    return `a native crash (${signal}) — a binding, not a JS exception`;
  }
  if (signal) return `killed by ${signal}`;
  if (code === 1) return "an uncaught exception or a fatal Node error";
  if (code === null || code === undefined) return "an exit with no code";
  return `exit code ${code}`;
}

/** The backoff before the nth crash restart (1-indexed). */
function crashRestartDelayMs(crashCount, backoffMs = DEFAULT_CRASH_BACKOFF_MS) {
  const index = Math.min(Math.max(1, crashCount), backoffMs.length) - 1;
  return backoffMs[index];
}

function getSignalExitCode(signal) {
  const signalNumber = signal ? os.constants.signals[signal] : undefined;
  return typeof signalNumber === "number" ? 128 + signalNumber : 1;
}

/**
 * The restart decision, as data, so the rule is testable without processes.
 *
 * `restarts` are the restarts already taken in the current window. A restart is
 * allowed for exit code 77 when a spawn factory was given, no shutdown is in
 * progress, and the window still has room.
 */
/**
 * The restart decision, as data, so the rule is testable without processes.
 *
 * `restarts` are the restarts already taken in the current window. A restart is
 * allowed for exit code 77 when a spawn factory was given, no shutdown is in
 * progress, and the window still has room.
 *
 * `crashes` are the crash restarts already taken in the crash window. A crash
 * (any exit that is not 77) is restarted only when the launcher opted in with
 * `crashRestartAvailable` — the default stays "a crash stops the launcher", so a
 * caller that has not verified that a restart costs its child nothing keeps the
 * old behaviour, and `lib/process-lifecycle-restart.test.mjs` pins both halves.
 */
function decideChildExit({
  code,
  signal,
  shuttingDown,
  restartAvailable,
  restarts = [],
  crashRestartAvailable = false,
  crashes = [],
  now = Date.now(),
  maxRestarts = DEFAULT_MAX_RESTARTS,
  windowMs = DEFAULT_RESTART_WINDOW_MS,
  maxCrashRestarts = DEFAULT_MAX_CRASH_RESTARTS,
  crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
  crashBackoffMs = DEFAULT_CRASH_BACKOFF_MS,
}) {
  if (shuttingDown) return { kind: "exit", reason: "shutdown" };
  if (code === NEXT_RESTART_EXIT_CODE) {
    if (!restartAvailable) {
      return { kind: "exit", reason: "restart-requested-no-supervisor" };
    }
    const recent = restarts.filter((at) => now - at < windowMs);
    if (recent.length >= maxRestarts) {
      return { kind: "exit", reason: "restart-storm", restarts: recent.length, windowMs };
    }
    return { kind: "restart", restarts: recent.length + 1, windowMs };
  }
  const recentCrashes = crashes.filter((at) => now - at < crashWindowMs);
  if (crashRestartAvailable) {
    if (recentCrashes.length >= maxCrashRestarts) {
      return {
        kind: "exit",
        reason: "crash-storm",
        crashes: recentCrashes.length,
        crashWindowMs,
        code: code ?? null,
        signal: signal ?? null,
      };
    }
    return {
      kind: "crash-restart",
      crashes: recentCrashes.length + 1,
      crashWindowMs,
      delayMs: crashRestartDelayMs(recentCrashes.length + 1, crashBackoffMs),
      code: code ?? null,
      signal: signal ?? null,
      description: describeChildExit(code, signal),
    };
  }
  return {
    kind: "exit",
    reason: signal ? "signal" : "code",
    code: code ?? null,
    signal: signal ?? null,
  };
}

function wireChildProcessLifecycle(
  child,
  parentProcess = process,
  timeoutMs = shutdownTimeoutMs,
  log = console.error,
  options = {},
) {
  const {
    restart,
    maxRestarts = DEFAULT_MAX_RESTARTS,
    restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
    onRestart,
    crashRestart,
    maxCrashRestarts = DEFAULT_MAX_CRASH_RESTARTS,
    crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
    crashBackoffMs = DEFAULT_CRASH_BACKOFF_MS,
    /** A test injects a synchronous scheduler; the launcher uses the real timer. */
    schedule = (fn, ms) => setTimeout(fn, ms),
    /** The child's last memory sample, read after it died (lib/server-memory.ts). */
    readHeartbeat,
    now = Date.now,
  } = options;
  const signalHandlers = new Map();
  let shutdownTimer;
  /** The child currently supervised; a restart replaces it. */
  let current = child;
  /** When the launcher itself asked the child to stop. */
  let shuttingDown = false;
  /** A crash restart waiting out its backoff. */
  let crashTimer = null;
  /** Set once the supervisor is standing down, so teardown runs once. */
  let stopped = false;
  /** Exit codes of the children that restarted; drives the rate limit. */
  const restarts = [];
  /** Exits of the children that crashed; drives the crash budget and the backoff. */
  const crashes = [];

  const forceKill = () => current.kill("SIGKILL");
  function unwire() {
    if (shutdownTimer) clearTimeout(shutdownTimer);
    if (crashTimer) {
      clearTimeout(crashTimer);
      crashTimer = null;
    }
    for (const [forwardedSignal, handler] of signalHandlers) {
      parentProcess.removeListener(forwardedSignal, handler);
    }
    current.removeListener("error", handleError);
    current.removeListener("exit", handleExit);
  }
  function handleError(error) {
    const failedToSpawn = current.pid === undefined;
    log(
      `[pi-web] ${failedToSpawn ? "could not run the Next.js process" : "Next.js process error"}: ${error.message}`,
    );
    if (failedToSpawn) {
      unwire();
      parentProcess.exit(1);
    }
  }
  /** Attach the supervision to the child under supervision right now. */
  function adopt(next) {
    current = next;
    current.on("error", handleError);
    current.once("exit", handleExit);
  }

  /** The memory the child last wrote, in the words an operator reads at 9 a.m. */
  function heartbeatLine() {
    if (typeof readHeartbeat !== "function") return null;
    let sample = null;
    try {
      sample = readHeartbeat();
    } catch {
      // A diagnostics file that cannot be read must never be the reason a crash is
      // reported with no explanation.
      return null;
    }
    if (!sample || typeof sample !== "object") return null;
    const mib = (bytes) => (typeof bytes === "number" ? Math.round(bytes / (1024 * 1024)) : "?");
    const runtime = sample.runtime && typeof sample.runtime === "object" ? sample.runtime : {};
    const peaks = sample.peaks && typeof sample.peaks === "object" ? sample.peaks : {};
    const trend = sample.trend && typeof sample.trend === "object" ? sample.trend : null;
    return (
      `[pi-web] the server's last memory sample: web rss ${mib(sample.rss)} MB, heap ${mib(sample.heapUsed)}/${mib(sample.heapTotal)} MB,` +
      ` external ${mib(sample.external)} MB, arrayBuffers ${mib(sample.arrayBuffers)} MB, managed ${mib(sample.managedBytes)} MB` +
      ` (peak ${mib(peaks.managedBytes)} MB, ${Math.round((sample.pressureRatio ?? 0) * 100)}% of the ${mib(sample.heapLimit)} MB ceiling)` +
      `; runtime rss ${mib(runtime.rss)} MB (${runtime.sessions ?? 0} sessions)` +
      (trend && trend.direction ? `; trend ${trend.direction} ${Math.round((trend.bytesPerMinute ?? 0) / (1024 * 1024))} MB/min` : "") +
      (Array.isArray(sample.pressureReasons) && sample.pressureReasons.length ? `; pressure: ${sample.pressureReasons.join(", ")}` : "")
    );
  }

  function handleExit(code, signal) {
    const decision = decideChildExit({
      code,
      signal,
      shuttingDown,
      restartAvailable: typeof restart === "function",
      restarts,
      now: now(),
      maxRestarts,
      windowMs: restartWindowMs,
      crashRestartAvailable: typeof crashRestart === "function",
      crashes,
      maxCrashRestarts,
      crashWindowMs,
      crashBackoffMs,
    });
    if (decision.kind === "restart") {
      restarts.push(now());
      const message = `[pi-web] the Next.js server asked to restart (exit ${code}) — starting a new server process (${decision.restarts} of ${maxRestarts} in ${Math.round(restartWindowMs / 60000)} min). The Pi SDK runtime is a separate process: its sessions, running generations, MCP children and background tasks keep running. What the restart interrupted is in agent-runs.jsonl beside the runtime's endpoint record (lib/agent-runtime-state.ts).`;
      (log === undefined ? console.error : log)(message);
      try {
        const next = restart();
        if (!next) throw new Error("the restart factory returned no process");
        adopt(next);
        onRestart?.(current);
      } catch (error) {
        log(`[pi-web] the Next.js server could not be restarted: ${error instanceof Error ? error.message : String(error)}`);
        parentProcess.exit(code ?? 1);
      }
      return;
    }
    if (decision.kind === "crash-restart") {
      crashes.push(now());
      log(
        `[pi-web] the Next.js server exited unexpectedly (${decision.description}) — restarting the web server in` +
        ` ${Math.round(decision.delayMs / 1000)} s (${decision.crashes} of ${maxCrashRestarts} in ${Math.round(crashWindowMs / 60000)} min).` +
        " The Pi SDK runtime is a separate process: its sessions, running generations, MCP children and background tasks keep running.",
      );
      const heartbeat = heartbeatLine();
      if (heartbeat) log(heartbeat);
      // The backoff is a ref'd timer on purpose: a launcher waiting to restart its
      // server is not finished, and an unref'd timer lets the process exit here.
      crashTimer = schedule(() => {
        crashTimer = null;
        if (shuttingDown) return;
        try {
          const next = crashRestart();
          if (!next) throw new Error("the crash restart factory returned no process");
          adopt(next);
          onRestart?.(current);
          log(`[pi-web] the Next.js server is running again (pid ${next.pid ?? "unknown"})`);
        } catch (error) {
          log(`[pi-web] the Next.js server could not be restarted: ${error instanceof Error ? error.message : String(error)}`);
          parentProcess.exit(code ?? 1);
        }
      }, decision.delayMs);
      return;
    }
    unwire();
    stopped = true;
    if (decision.reason === "restart-requested-no-supervisor") {
      log(
        "[pi-web] the Next.js server restarted itself (exit 77: the dev heap-threshold policy). " +
        "This launcher cannot restart it, so it is stopping with it.",
      );
    } else if (decision.reason === "restart-storm") {
      log(
        `[pi-web] the Next.js server asked to restart ${decision.restarts} times in ${Math.round((decision.windowMs ?? restartWindowMs) / 60000)} minutes. ` +
        "That is a server that cannot start, not memory pressure; stopping instead of restarting in a loop.",
      );
    } else if (decision.reason === "crash-storm") {
      log(
        `[pi-web] the Next.js server crashed ${decision.crashes} times in ${Math.round((decision.crashWindowMs ?? crashWindowMs) / 60000)} minutes. ` +
        `Last exit: ${describeChildExit(decision.code, decision.signal)}. That is a server that cannot stay up, not a ` +
        "transient fault; stopping instead of restarting in a loop. The Pi SDK runtime was not restarted and its sessions are untouched.",
      );
      const heartbeat = heartbeatLine();
      if (heartbeat) log(heartbeat);
    }
    // A shutdown the user asked for needs no explanation; anything else left
    // the window closing with no stated reason.
    const explained = ["restart-requested-no-supervisor", "restart-storm", "crash-storm"].includes(decision.reason);
    if (!shuttingDown && !explained) {
      log(
        `[pi-web] Next.js exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`,
      );
    }
    parentProcess.exit(code ?? getSignalExitCode(signal));
  }

  for (const signal of forwardedSignals) {
    const handler = () => {
      if (shutdownTimer) {
        forceKill();
        return;
      }
      shuttingDown = true;
      shutdownTimer = setTimeout(forceKill, timeoutMs);
      shutdownTimer.unref();
      current.kill(signal);
    };
    signalHandlers.set(signal, handler);
    parentProcess.on(signal, handler);
  }
  current.on("error", handleError);
  current.once("exit", handleExit);

  return {
    /** The child under supervision right now (a restart replaces it). */
    getChild: () => current,
    isStopped: () => stopped,
  };
}

module.exports = {
  DEFAULT_MAX_RESTARTS,
  DEFAULT_MAX_CRASH_RESTARTS,
  DEFAULT_RESTART_WINDOW_MS,
  DEFAULT_CRASH_WINDOW_MS,
  DEFAULT_CRASH_BACKOFF_MS,
  NEXT_RESTART_EXIT_CODE,
  crashRestartDelayMs,
  decideChildExit,
  describeChildExit,
  forwardedSignals,
  getSignalExitCode,
  wireChildProcessLifecycle,
};
