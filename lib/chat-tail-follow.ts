export type ScrollGeometry = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

export function syncChatTailToBottom(container: ScrollGeometry | null, attached: boolean): boolean {
  if (!container || !attached) return false;
  container.scrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  return true;
}

export function createTailFollowScheduler(
  requestFrame: (callback: FrameRequestCallback) => number,
  cancelFrame: (frame: number) => void,
) {
  let frame: number | null = null;
  let generation = 0;

  return {
    schedule<T>(token: T, isCurrent: (token: T) => boolean, run: () => void): boolean {
      if (frame !== null) return false;
      const scheduledGeneration = generation;
      let scheduledFrame = 0;
      scheduledFrame = requestFrame(() => {
        // A cancelled callback must not clear the handle of a newer scheduled frame.
        if (frame !== scheduledFrame) return;
        frame = null;
        if (scheduledGeneration !== generation || !isCurrent(token)) return;
        run();
      });
      frame = scheduledFrame;
      return true;
    },
    cancel(): void {
      generation += 1;
      if (frame !== null) cancelFrame(frame);
      frame = null;
    },
    get pending(): boolean { return frame !== null; },
  };
}
