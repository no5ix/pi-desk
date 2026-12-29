import type { EventBusController } from "@earendil-works/pi-coding-agent";

export interface PluginWorkerEventBusOptions {
  raw: EventBusController;
  hasWorkerSubscriber: (channel: string) => boolean;
  emitToWorker: (channel: string, payload: unknown) => Promise<unknown>;
  onWorkerError?: (error: unknown) => void;
  onWorkerSubscription?: (channel: string, hostOwned: boolean, sourcePath: string | undefined, removed: boolean) => void;
  onClearSubscriptions?: () => void;
}

export interface PluginWorkerEventBus extends EventBusController {
  /** Emit a worker-originated frame without routing it back to the worker. */
  emitFromWorker(channel: string, payload: unknown): void;
  /** Recognize a synchronous worker-originated emission on this channel. */
  isWorkerOrigin(channel: string): boolean;
  updateSubscription(channel: string, hostOwned: boolean, sourcePath: string | undefined, removed?: boolean): void;
  clearSubscriptions(): void;
}

/** Route two EventBus instances without sharing a process-local registry. */
export function createPluginWorkerEventBus(options: PluginWorkerEventBusOptions): PluginWorkerEventBus {
  const workerOriginChannels = new Map<string, number>();
  const clearSubscriptions = () => {
    workerOriginChannels.clear();
    options.onClearSubscriptions?.();
  };
  const reportError = (error: unknown) => {
    if (options.onWorkerError) options.onWorkerError(error);
    else console.error("sandboxed plugin event bus forwarding failed:", error);
  };
  return {
    on: options.raw.on.bind(options.raw),
    emit(channel: string, payload: unknown): void {
      // Host and worker extensions are independent subscribers to the same
      // logical event bus. Forwarding to the worker must not short-circuit the
      // host EventBus: both sides need to observe a single emission.
      if (options.hasWorkerSubscriber(channel)) {
        // A broken worker bridge must not prevent the host's own subscribers
        // from observing the event. Handle both synchronous throws and rejected
        // promises from adapters/embedders.
        try {
          void Promise.resolve(options.emitToWorker(channel, payload)).catch(reportError);
        } catch (error) {
          reportError(error);
        }
      }
      options.raw.emit(channel, payload);
    },
    emitFromWorker(channel: string, payload: unknown): void {
      workerOriginChannels.set(channel, (workerOriginChannels.get(channel) ?? 0) + 1);
      try { options.raw.emit(channel, payload); }
      finally {
        const count = workerOriginChannels.get(channel) ?? 1;
        if (count <= 1) workerOriginChannels.delete(channel);
        else workerOriginChannels.set(channel, count - 1);
      }
    },
    isWorkerOrigin(channel: string): boolean {
      return (workerOriginChannels.get(channel) ?? 0) > 0;
    },
    updateSubscription(channel: string, hostOwned: boolean, sourcePath?: string, removed = false): void {
      options.onWorkerSubscription?.(channel, hostOwned, sourcePath, removed);
    },
    clearSubscriptions,
    clear: () => {
      options.raw.clear();
      clearSubscriptions();
    },
  };
}
