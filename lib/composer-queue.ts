import { randomUUID } from "node:crypto";
import type { PendingComposerMessage } from "./composer-queue-types";
import { registerCachePruner } from "./cache-registry.ts";
// The .ts specifier keeps this chain loadable under `node --experimental-strip-types`.
import {
  getComposerOutboxQueueItems,
  replaceComposerOutboxQueues,
  setComposerOutboxQueueItems,
  takeComposerOutboxSteering,
} from "./composer-outbox-store.ts";

type QueueState = { items: PendingComposerMessage[]; paused: boolean; version: number };

type ComposerQueueCallbacks = {
  canDeliver: () => boolean;
  deliver: (item: PendingComposerMessage, steer: boolean) => Promise<unknown>;
  changed: (items: PendingComposerMessage[], version: number) => void;
  failed: (error: unknown) => void;
};
// Survive wrapper idle eviction and Next hot reload, just like live sessions.
const registry = globalThis as typeof globalThis & { __piComposerQueues?: Map<string, QueueState> };
function stateFor(id: string): QueueState {
  const queues = registry.__piComposerQueues ??= new Map();
  let state = queues.get(id);
  if (!state) {
    // The restart-safety copy: prompts queued before the process died wait in the store, and the
    // tray shows them the moment anyone asks for this session's queue. Nothing calls `wake()` on
    // the way in: a restored queue waits for the reader's `Send now` or for a run to end, so a
    // session reopened after a week never starts a run of its own.
    queues.set(id, state = { items: getComposerOutboxQueueItems(id), paused: false, version: 0 });
  }
  state.version ??= 0;
  return state;
}

/**
 * Move a session's persisted steering / follow-up rows into its composer queue: the read routes
 * call this before answering `session.queuedMessages` and the wrapper constructor calls it at
 * birth, so the tray of a session reopened after a restart carries the steer the reader sent
 * into the run that died. The steering record is taken, not copied: from here the rows are
 * composer rows, with the tray's whole set of controls. Returns the number of rows added.
 */
export function adoptComposerSteeringIntoQueue(sessionId: string): number {
  const state = stateFor(sessionId);
  const taken = takeComposerOutboxSteering(sessionId);
  const rows = [...taken.steering, ...taken.followUp];
  if (rows.length === 0) return 0;
  let added = 0;
  for (const row of rows) {
    if (state.items.length >= 100) break;
    state.items.push({ id: row.id, message: row.message, ...(row.images?.length ? { images: row.images } : {}) });
    added++;
  }
  if (added > 0) {
    state.version++;
    setComposerOutboxQueueItems(sessionId, state.items);
  }
  return added;
}

export function getPendingComposerMessages(sessionId: string): PendingComposerMessage[] {
  // Through stateFor on purpose: a closed session has no ComposerQueue instance, and the routes
  // read the tray for exactly such sessions - hydration from the restart-safety copy has to
  // happen on the read, not only at a wrapper's birth.
  return stateFor(sessionId).items.map(item => ({ ...item }));
}

export function getComposerQueueVersion(sessionId: string): number {
  return stateFor(sessionId).version;
}

/** Editable outbox. Items enter the SDK only when claimed for delivery.
 * Never clear/rebuild SDK queues: that loses attachments and races its agent loop.
 */
export class ComposerQueue {
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private delivering = false;
  private readonly state: QueueState;
  private readonly callbacks: ComposerQueueCallbacks;
  readonly sessionId: string;

  constructor(sessionId: string, callbacks: ComposerQueueCallbacks) {
    this.callbacks = callbacks;
    this.sessionId = sessionId;
    this.state = stateFor(sessionId);
  }

  snapshot() { return this.state.items.map(item => ({ ...item })); }
  get version() { return this.state.version; }

  enqueue(message: string, images?: PendingComposerMessage["images"], id = randomUUID()) {
    if (typeof message !== "string" || (!message.trim() && !images?.length)) throw new Error("Message is empty");
    if (this.state.items.length >= 100) throw new Error("Too many queued messages");
    const item = { id, message, ...(images?.length ? { images } : {}) };
    this.state.items.push(item);
    this.state.paused = false;
    this.changed();
    this.wake();
    return item;
  }

  /**
   * A restored row: the same queue, the same controls, and no `wake()` — a steering row from a
   * run that died with the process must not start a run by itself on the next open.
   */
  restore(message: string, images?: PendingComposerMessage["images"], id = randomUUID()) {
    if (typeof message !== "string" || !message.trim()) return null;
    if (this.state.items.length >= 100) return null;
    const item = { id, message, ...(images?.length ? { images } : {}) };
    this.state.items.push(item);
    this.changed();
    return item;
  }

  /** Steering / follow-up rows left by a dead run become composer rows of this queue. */
  adoptPersistedSteering(): number {
    return adoptComposerSteeringIntoQueue(this.sessionId);
  }

  take(id: string) {
    const index = this.state.items.findIndex(item => item.id === id);
    // Idle delivery, another window or a rapid second click may win the claim.
    // Missing is a normal no-op; never send or restore the original again.
    if (index < 0) return null;
    const [item] = this.state.items.splice(index, 1);
    this.changed();
    return item;
  }

  async sendNow(id: string) {
    const item = this.take(id);
    if (!item) return;
    try {
      await this.callbacks.deliver(item, true);
    } catch (error) {
      this.state.items.unshift(item);
      this.pause();
      this.changed();
      throw error;
    }
  }

  pause() { this.state.paused = true; }

  wake() {
    if (this.disposed || this.timer || this.delivering || this.state.paused || !this.state.items.length) return;
    // agent_settled is emitted before SDK idle flags and RPC admission settle.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, 0);
  }

  private async drain() {
    if (this.disposed || this.delivering || this.state.paused || !this.state.items.length || !this.callbacks.canDeliver()) return;
    const item = this.take(this.state.items[0].id);
    if (!item) return;
    this.delivering = true;
    try {
      await this.callbacks.deliver(item, false);
    } catch (error) {
      this.state.items.unshift(item);
      this.pause();
      this.changed();
      this.callbacks.failed(error);
    } finally {
      this.delivering = false;
      this.wake();
    }
  }

  private changed() {
    this.state.version++;
    setComposerOutboxQueueItems(this.sessionId, this.state.items);
    this.callbacks.changed(this.snapshot(), this.version);
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

// --- memory pressure (lib/server-memory.ts) --------------------------------
// A queue holds the prompts waiting behind a run, base64 attachments included:
// a 10 MB image is 13.3 million characters in the heap. Queues outlive the
// wrapper — they are kept for sessions that are closed, finished or deleted —
// and nothing caps them. An empty queue costs a Map entry, so pressure drops
// those first; a queue with items goes only when the whole sum is over budget,
// which is the moment a queued prompt is worth less than the server staying up.

/** Characters of prompt text and attachment data queued, across all sessions. */
export function composerQueueBytes(): number {
  let bytes = 0;
  for (const state of registry.__piComposerQueues?.values() ?? []) {
    for (const item of state.items) {
      bytes += item.message.length;
      for (const image of item.images ?? []) bytes += image.data.length;
    }
  }
  return bytes;
}

/** Drop empty queues first, then whole sessions, oldest first, to `targetBytes`. */
export function shrinkComposerQueues(targetBytes: number): number {
  const queues = registry.__piComposerQueues;
  if (!queues) return 0;
  const before = composerQueueBytes();
  let total = before;
  const freedBy = (state: QueueState) => {
    let freed = 0;
    for (const item of state.items) {
      freed += item.message.length;
      for (const image of item.images ?? []) freed += image.data.length;
    }
    return freed;
  };
  for (const [id, state] of [...queues.entries()]) {
    if (state.items.length === 0) queues.delete(id);
  }
  for (const [id, state] of [...queues.entries()]) {
    if (total <= Math.max(0, targetBytes)) break;
    total -= freedBy(state);
    queues.delete(id);
  }
  // The disk copy follows the valve: a queue the memory-pressure policy dropped must not
  // resurrect itself on the next boot.
  replaceComposerOutboxQueues(
    [...queues.entries()].map(([id, state]): [string, readonly PendingComposerMessage[]] => [id, state.items]),
  );
  return Math.max(0, before - total);
}

registerCachePruner({
  name: "composer queues",
  bytes: composerQueueBytes,
  prune: shrinkComposerQueues,
});
