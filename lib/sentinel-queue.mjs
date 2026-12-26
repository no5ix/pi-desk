const SENTINEL_QUEUES_KEY = "__piDeskSentinelQueues";

function sentinelQueues() {
  const globals = globalThis;
  const existing = globals[SENTINEL_QUEUES_KEY];
  if (existing instanceof Map) return existing;
  const created = new Map();
  globals[SENTINEL_QUEUES_KEY] = created;
  return created;
}

/**
 * Serialize permission reviews per worker without making a cancelled caller wait
 * for the review ahead of it. A cancelled queued callback remains in the promise
 * chain, but it checks the signal before doing any work and therefore drains as a
 * no-op when its predecessor settles.
 */
export function enqueueSentinelRequest(workerSessionId, work, { signal, onAbort } = {}) {
  const queues = sentinelQueues();
  const previous = queues.get(workerSessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => {
    if (signal?.aborted) return onAbort?.();
    return work();
  });
  queues.set(workerSessionId, next);

  const cleanup = () => {
    if (queues.get(workerSessionId) === next) queues.delete(workerSessionId);
  };
  // Attach both handlers so cleanup itself never creates an unhandled rejection.
  void next.then(cleanup, cleanup);

  if (!signal || !onAbort) return next;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => {
      try { finish(resolve, onAbort()); }
      catch (error) { finish(reject, error); }
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    next.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}
