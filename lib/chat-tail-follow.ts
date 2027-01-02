/**
 * Coalesces transcript ResizeObserver notifications into one post-layout tail correction.
 * The caller owns the follow-state check; it is deliberately evaluated at execution time so a
 * user scroll or session transition can invalidate a correction that was already queued.
 */
export interface TailFollowSchedulerOptions {
  requestFrame: (callback: () => void) => number;
  cancelFrame: (frame: number) => void;
  synchronize: () => void;
}

export interface TailFollowScheduler {
  schedule(): void;
  cancel(): void;
  dispose(): void;
}

export function createTailFollowScheduler(options: TailFollowSchedulerOptions): TailFollowScheduler {
  let frame: number | null = null;
  let disposed = false;

  const cancel = () => {
    if (frame !== null) {
      options.cancelFrame(frame);
      frame = null;
    }
  };

  return {
    schedule() {
      if (disposed || frame !== null) return;
      frame = options.requestFrame(() => {
        frame = null;
        if (!disposed) options.synchronize();
      });
    },
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
