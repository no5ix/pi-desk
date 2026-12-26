/**
 * The trusted child launcher is provisioned with the Pi runtime, not by each
 * session. Turning strict mode on while an already-running runtime was started
 * with mode off therefore requires a controlled runtime restart before new
 * sessions can register their executors.
 */
export async function restartRuntimeForStrictModeTransition(previousMode, nextMode, lifecycle, options = {}) {
  if (previousMode !== "off" || nextMode !== "strict") {
    return { restarted: false };
  }

  const stopped = await lifecycle.stopRuntime({
    ...options,
    reason: "per-session strict sandbox enabled",
  });
  if (!stopped.stopped && !/^(?:no runtime endpoint record|no live runtime)/i.test(stopped.reason ?? "")) {
    throw new Error("Could not stop the existing Pi runtime before enabling strict session sandboxes: " + (stopped.reason || "unknown stop failure"));
  }

  const started = await lifecycle.ensureRuntime(options);
  if (started.startFailed || !started.record) {
    throw new Error("Strict session sandbox was saved, but the Pi runtime could not restart with its trusted child launcher: " + (started.startFailed || "runtime readiness was not confirmed"));
  }
  return { restarted: true, runtime: started };
}
