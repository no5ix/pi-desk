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
// So the policy distinguishes three exits, by name:
//
//   - a shutdown the operator asked for (SIGINT/SIGTERM reached the launcher):
//     forward it, give the child a grace window, force-kill past it, and exit
//     with the conventional status. Quiet: ctrl+c is not an incident.
//   - a restart Next asked for (exit code 77, `RESTART_EXIT_CODE`): start a new
//     child, up to a bounded rate. Running agents are not protected here —
//     nothing in this process can protect another process's memory — they are
//     protected by Next no longer asking (the switch above). The journal
//     (`lib/agent-runtime-state.ts`) records what a restart interrupted.
//   - anything else (a crash, a signal, a build error): report it with the
//     reason and propagate the exit, because restarting a crash loop hides the
//     crash.
//
// The rate limit is the part that keeps this honest: a restart storm that
// outlives its window means the child cannot start, and the launcher must say
// so and stop rather than spin.

/** Next's `RESTART_EXIT_CODE` (`next/dist/server/lib/utils.js`). */
const NEXT_RESTART_EXIT_CODE = 77;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("node:os");

const forwardedSignals = ["SIGINT", "SIGTERM"];
const shutdownTimeoutMs = 5_000;
/** Restart requests this frequent mean the child cannot start at all. */
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 10 * 60_000;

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
function decideChildExit({
  code,
  signal,
  shuttingDown,
  restartAvailable,
  restarts = [],
  now = Date.now(),
  maxRestarts = DEFAULT_MAX_RESTARTS,
  windowMs = DEFAULT_RESTART_WINDOW_MS,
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
    now = Date.now,
  } = options;
  const signalHandlers = new Map();
  let shutdownTimer;
  /** The child currently supervised; a restart replaces it. */
  let current = child;
  /** When the launcher itself asked the child to stop. */
  let shuttingDown = false;
  /** Set once the supervisor is standing down, so teardown runs once. */
  let stopped = false;
  /** Exit codes of the children that restarted; drives the rate limit. */
  const restarts = [];

  const forceKill = () => current.kill("SIGKILL");
  function unwire() {
    if (shutdownTimer) clearTimeout(shutdownTimer);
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
    });
    if (decision.kind === "restart") {
      restarts.push(now());
      const message = `[pi-web] the Next.js server asked to restart (exit ${code}) — starting a new server process (${decision.restarts} of ${maxRestarts} in ${Math.round(restartWindowMs / 60000)} min). Agents that were running in it are gone: see ~/.pi-web/runtime/agent-runs.jsonl for what was interrupted.`;
      (log === undefined ? console.error : log)(message);
      try {
        const next = restart();
        if (!next) throw new Error("the restart factory returned no process");
        current = next;
        current.on("error", handleError);
        current.once("exit", handleExit);
        onRestart?.(current);
      } catch (error) {
        log(`[pi-web] the Next.js server could not be restarted: ${error instanceof Error ? error.message : String(error)}`);
        parentProcess.exit(code ?? 1);
      }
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
    }
    // A shutdown the user asked for needs no explanation; anything else left
    // the window closing with no stated reason.
    if (!shuttingDown && decision.reason !== "restart-requested-no-supervisor" && decision.reason !== "restart-storm") {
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
  DEFAULT_RESTART_WINDOW_MS,
  NEXT_RESTART_EXIT_CODE,
  decideChildExit,
  forwardedSignals,
  getSignalExitCode,
  wireChildProcessLifecycle,
};
