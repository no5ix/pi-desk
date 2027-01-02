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
//
// Stopping is a ladder, not one signal. A child that ignores `SIGTERM` — the
// shape behind "ctrl+c won't stop the dev server" — is moved on with `SIGINT`
// and then killed, and a launcher that was asked to stop says so once, at the
// first signal, instead of printing the child's exit as an accident.
//
// The gate (`createTerminationSignalGate`) covers the window the supervision
// cannot: a launcher that `await`s before it spawns (its runtime start) has no
// child to protect and no handler installed, so a signal in that window killed
// the launcher by Node's default and left whatever the start-up had produced.
// The gate records the signal, lets the start-up finish its own cleanup, and
// exits with the conventional status.
//
// A child spawned by `spawnOwnedChildProcess` runs in a process group of its
// own, so the ladder can reach the processes `next dev` forks under itself, not
// only the child this launcher spawned. A group is only ever signalled when the
// child is its leader and, on Linux, when the group is verified to belong to a
// process that was alive when the group was opened.
//
// The Pi SDK runtime is never in any of this. It is the user's daemon, spawned
// detached by `bin/runtime.mjs` in a session of its own, and no launcher,
// supervisor, or process-group kill stops it (AGENTS §7).

/** Next's `RESTART_EXIT_CODE` (`next/dist/server/lib/utils.js`). */
const NEXT_RESTART_EXIT_CODE = 77;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("node:child_process");
const forwardedSignals = ["SIGINT", "SIGTERM"];
const shutdownTimeoutMs = 5_000;
/** A start-up cleanup gets this long before the launcher exits on its own. */
const DEFAULT_STARTUP_SHUTDOWN_GRACE_MS = 5_000;
/** How long each polite signal is allowed to work before the next one. */
const PROCESS_SHUTDOWN_TERM_GRACE_MS = 3_000;
const PROCESS_SHUTDOWN_INT_GRACE_MS = 3_000;
/** The ladder's release sits this far behind its last stage, never before it. */
const PROCESS_SHUTDOWN_RELEASE_SLACK_MS = 250;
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

/**
 * A signal that arrives while the launcher is still starting.
 *
 * `open()` is the hand-over: from that call the supervised child owns shutdown.
 * A signal before it is remembered, the start-up's own `onStartupSignal` cleanup
 * runs, and the launcher exits with the conventional status — so a Ctrl+C
 * during the runtime start stops what that start-up produced instead of leaving
 * it behind. The cleanup is bounded: a launcher must not hang on a process it
 * no longer controls.
 */
function createTerminationSignalGate(targetProcess = process, options = {}) {
  const signals = [...(options.signals ?? forwardedSignals)];
  const startupDeadlineMs = options.startupDeadlineMs ?? DEFAULT_STARTUP_SHUTDOWN_GRACE_MS;
  const onStartupSignal = options.onStartupSignal;
  /** `starting` until the child is wired, `running` after, `stopping`/`closed` once asked. */
  let phase = "starting";
  let signal = null;

  const finish = async (received) => {
    try {
      await onStartupSignal?.(received);
    } catch {
      // A cleanup that failed is not a reason to hang, and never a reason to
      // leave the process standing.
    }
    targetProcess.exit(getSignalExitCode(received));
  };

  const handle = (received) => {
    if (signal) return;
    signal = received;
    // After `open()` the supervisor's own handler runs the ladder.
    if (phase === "running") return;
    const starting = phase === "starting";
    phase = "stopping";
    void finish(received);
    if (starting) {
      const backstop = setTimeout(() => targetProcess.exit(getSignalExitCode(received)), startupDeadlineMs);
      backstop.unref?.();
    }
  };

  const listeners = signals.map((name) => [name, () => handle(name)]);
  for (const [name, listener] of listeners) targetProcess.on(name, listener);

  return {
    getSignal: () => signal,
    /** Hand shutdown to the supervised child. A signal already received exits now. */
    open() {
      phase = "running";
      const received = signal;
      if (!received) return;
      phase = "stopping";
      targetProcess.exit(getSignalExitCode(received));
    },
    /** The child is gone: a pending signal is settled by the start-up cleanup. */
    close() {
      phase = "closed";
      if (signal) void finish(signal);
    },
    dispose() {
      for (const [name, listener] of listeners) targetProcess.removeListener(name, listener);
      listeners.length = 0;
    },
  };
}

/** The process group a child leads, or `undefined` when it leads none. */
function childProcessGroup(child) {
  if (process.platform === "win32") return undefined;
  const pid = child?.pid;
  return typeof pid === "number" && pid > 0 && child?.detached === true ? pid : undefined;
}

/**
 * Linux: does the group still belong to the process that opened it? A PID is
 * reused, and a group kill aimed at a reused PID reaches a stranger's processes.
 * The child's start time (its `/proc` stat, field 20) is compared with the boot
 * time: a process older than the group's opening can be the one that led it.
 * Where `/proc` is not readable the answer is no, and the single process is
 * signalled instead of a group.
 */
function childProcessGroupIsOwned(group, child, read = fs.readFileSync) {
  const pid = child?.pid;
  if (typeof pid !== "number" || pid <= 0) return false;
  if (childProcessGroup(child) !== group) return false;
  if (process.platform !== "linux") return true;
  try {
    const stat = String(read(`/proc/${pid}/stat`, "utf8"));
    // The comm field is in parentheses and may hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (Number(fields[2]) !== group) return false;
    const starttime = Number(fields[19]);
    const uptime = Number(String(read("/proc/uptime", "utf8")).split(/\s+/)[0]);
    if (!Number.isFinite(starttime) || !Number.isFinite(uptime)) return false;
    return starttime * 1000 <= readUnixTimeMs() - uptime * 1000;
  } catch {
    return false;
  }
}

/** Unix milliseconds, the unit `/proc`'s times are compared against. */
function readUnixTimeMs() {
  return Date.now();
}

/**
 * Stop a child and, when it leads a process group, everything in that group:
 * `SIGTERM`, `SIGINT`, `SIGKILL` — each polite signal given a grace window, the
 * kill unconditional. A child that ignores `SIGTERM` is the reason the ladder
 * exists; the kill is the reason the launcher is never left standing.
 */
function shutdownChild(child, graceMs = shutdownTimeoutMs, options = {}) {
  return new Promise((resolve) => {
    const { onStage, ownsGroup = childProcessGroupIsOwned } = options;
    if (!child || child.exitCode != null || child.signalCode != null) {
      resolve();
      return;
    }
    const group = childProcessGroup(child);
    const tree = group !== undefined && ownsGroup(group, child);
    const send = (name) => {
      if (tree) {
        try {
          process.kill(-group, name);
          return true;
        } catch {
          // The group is gone; the child itself is the last thing to try.
        }
      }
      try {
        child.kill(name);
        return true;
      } catch {
        return false;
      }
    };
    const total = Math.max(1, graceMs);
    const firstSignal = options.firstSignal ?? "SIGTERM";
    // The launcher's own policy: forward the signal the operator sent and give
    // the child the whole grace window. A caller that wants an extra polite step
    // asks for it and the window is split, never extended.
    const stages = [[firstSignal, total]];
    if (options.politeStages?.includes("SIGINT")) {
      const firstMs = Math.min(PROCESS_SHUTDOWN_TERM_GRACE_MS, Math.max(1, Math.floor(total / 2)));
      const intMs = Math.min(PROCESS_SHUTDOWN_INT_GRACE_MS, Math.max(1, total - firstMs));
      stages[0] = [firstSignal, firstMs];
      stages.push(["SIGINT", intMs]);
    }
    stages.push(["SIGKILL", 0]);
    let index = 0;
    let stepTimer;
    let finishTimer;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (stepTimer) clearTimeout(stepTimer);
      if (finishTimer) clearTimeout(finishTimer);
      child.removeListener("exit", finish);
      resolve();
    };
    const step = () => {
      if (settled) return;
      const [name, wait] = stages[index++];
      onStage?.(name, index, stages.length);
      send(name);
      // A real `ChildProcess` has the exit fields as `null` while it runs; a
      // stand-in in a test may leave them `undefined`. Only a set value is gone.
      if (child.exitCode != null || child.signalCode != null) {
        finish();
        return;
      }
      if (wait <= 0) {
        finish();
        return;
      }
      stepTimer = setTimeout(step, wait);
      stepTimer.unref?.();
    };
    // The child's own exit ends the ladder: nothing is left to stop, and an
    // armed timer would signal a process that is already gone - or a PID since
    // reused by one this launcher does not own.
    child.on("exit", finish);
    // A child the launcher cannot signal (a group it no longer owns, a dead
    // process) must not hold the launcher: the deadline releases it. It sits
    // strictly after the ladder's last stage, so the release never outruns the
    // kill that the release is meant to follow.
    const ladderMs = stages.slice(0, -1).reduce((sum, [, wait]) => sum + Math.max(0, wait), 0);
    finishTimer = setTimeout(finish, ladderMs + PROCESS_SHUTDOWN_RELEASE_SLACK_MS);
    finishTimer.unref?.();
    step();
  });
}

/**
 * Spawn a child that leads a process group of its own (POSIX), so the shutdown
 * ladder reaches the processes the child forks — `next dev` runs the real
 * server as a child of its own, and a signal to the spawn target alone leaves
 * that server behind. Its stdin is `ignore`: the child must never sit on a
 * terminal reading a pipe nobody owns.
 */
function spawnOwnedChildProcess(command, args, options = {}) {
  const { shell = false, ...spawnOptions } = options;
  const detached = process.platform !== "win32";
  const child = spawn(command, args, {
    ...spawnOptions,
    shell,
    env: spawnOptions.env ?? process.env,
    detached,
  });
  // `spawn()` keeps its options; the record is what `childProcessGroup()` reads.
  Object.defineProperty(child, "detached", { value: detached, configurable: true });
  return child;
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
    killSignal,
  } = options;
  const signalHandlers = new Map();
  let shutdownTimer;
  let shutdownInFlight = false;
  /** Set when the launcher has been told to exit, so two paths never race. */
  let exiting = false;
  /** The child currently supervised; a restart replaces it. */
  let current = child;
  /** When the launcher itself asked the child to stop. */
  let shuttingDown = false;
  /** Set once the supervisor is standing down, so teardown runs once. */
  let stopped = false;
  /** Exit codes of the children that restarted; drives the rate limit. */
  const restarts = [];

  const forceKill = () => current.kill("SIGKILL");
  /** One exit, from whoever gets there first (the child's exit, the ladder, a spawn failure). */
  function exitParent(code) {
    if (exiting) return;
    exiting = true;
    parentProcess.exit(code);
  }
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
      exitParent(1);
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
        exitParent(code ?? 1);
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
    exitParent(code ?? getSignalExitCode(signal));
  }

  for (const signal of forwardedSignals) {
    const handler = () => {
      if (shutdownInFlight) {
        // A second signal means the first is not working: skip to the kill.
        forceKill();
        return;
      }
      // A shutdown the user asked for is not an incident and says nothing: a
      // child that cannot be signalled reports itself (`handleError`), and the
      // kill at the end of the ladder is the policy working, not news.
      shuttingDown = true;
      shutdownInFlight = true;
      const target = current;
      // A dev launcher passes `killSignal: "SIGKILL"`: the graceful path is
      // the crash. A `next dev` that takes SIGTERM/SIGINT tears down its
      // Turbopack loader pool by SIGINT-ing the workers, and a pool worker
      // killed mid-`evaluate` prints the loader-crash block on the
      // operator's terminal ("Node.js subprocess crashed while evaluating
      // loaders … Node.js process exited with signal: 2 (SIGINT) … reading
      // packet length"). The whole tree lives in the child's own process
      // group, so one SIGKILL ends CLI, server and loader pool together -
      // no signal reaches a worker, no half-torn-down pool prints anything.
      // The measured case: stopping the gateway-owned dev server on the
      // default port (30141, the Tailscale Serve entry) while a page compile
      // was running.
      const ladderOptions = { firstSignal: killSignal ?? signal };
      // The ladder owns the stop: `SIGTERM`, then `SIGINT`, then the kill, each
      // polite signal inside the grace window. A shutdown the user asked for
      // stays quiet; a child that ignored every polite signal is news.
      const ladder = shutdownChild(target, timeoutMs, ladderOptions);
      void ladder.then(() => {
        // The child's exit already ended the launcher when it arrived first
        // (`stopped`); a child that never exits is stopped by the ladder, and
        // the launcher leaves with the signal's conventional status.
        if (!stopped) exitParent(getSignalExitCode(signal));
      });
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
  DEFAULT_STARTUP_SHUTDOWN_GRACE_MS,
  NEXT_RESTART_EXIT_CODE,
  PROCESS_SHUTDOWN_INT_GRACE_MS,
  PROCESS_SHUTDOWN_TERM_GRACE_MS,
  childProcessGroup,
  childProcessGroupIsOwned,
  createTerminationSignalGate,
  decideChildExit,
  forwardedSignals,
  getSignalExitCode,
  readUnixTimeMs,
  shutdownChild,
  spawnOwnedChildProcess,
  wireChildProcessLifecycle,
};
