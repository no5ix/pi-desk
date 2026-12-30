"use client";

import type { TerminalEvent } from "./terminal-manager";

export interface TerminalEventHandlers {
  onEvent(event: TerminalEvent): void;
  onOpen?(): void;
  onError?(closed: boolean): void;
}
interface TerminalEnvelope { terminalId: string; event: TerminalEvent; }

const subscribers = new Map<string, Set<TerminalEventHandlers>>();
const cursors: Record<string, number> = {};
const finished = new Set<string>();
let source: EventSource | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let paused = false;
const MEMBERSHIP_DEBOUNCE_MS = 100;
const CLOSED_RETRY_MS = 3_000;
const CONNECTING_STALE_MS = 30_000;
let lastErrorAt = 0;

function activeIds(): string[] { return [...subscribers.keys()].filter((id) => !finished.has(id)); }
function notifyOpen(): void {
  for (const [id, handlers] of subscribers) {
    if (finished.has(id)) continue;
    for (const handler of [...handlers]) { try { handler.onOpen?.(); } catch { /* isolate consumers */ } }
  }
}
function notifyError(closed: boolean): void {
  for (const [id, handlers] of subscribers) {
    if (finished.has(id)) continue;
    for (const handler of [...handlers]) { try { handler.onError?.(closed); } catch { /* isolate consumers */ } }
  }
}
function closeSource(): void { source?.close(); source = null; }
function openSource(): void {
  if (paused || source) return;
  const ids = activeIds();
  if (ids.length === 0) return;
  const params = new URLSearchParams();
  params.set("ids", JSON.stringify(ids));
  // EventSource carries the composite cursor in Last-Event-ID on automatic reconnect.
  // This query cursor seeds a new source after the subscribed terminal set changes.
  // IDs are already in the URL. Align offsets to that list instead of repeating
  // every UUID in a cursor object; this keeps large terminal sets below common
  // request-line limits while preserving null for terminals with no known cursor.
  params.set("cursors", btoa(JSON.stringify(ids.map((id) => (
    Number.isSafeInteger(cursors[id]) && cursors[id] >= 0 ? cursors[id] : null
  )))));
  const stream = new EventSource(`/api/terminal/events?${params.toString()}`);
  source = stream;
  lastErrorAt = 0;
  stream.onopen = () => { if (source === stream) { lastErrorAt = 0; notifyOpen(); } };
  stream.onmessage = (message) => {
    if (source !== stream) return;
    let envelope: TerminalEnvelope;
    try { envelope = JSON.parse(message.data) as TerminalEnvelope; } catch { return; }
    const id = envelope?.terminalId;
    if (typeof id !== "string" || !envelope.event || !subscribers.has(id)) return;
    if (envelope.event.type === "output") cursors[id] = envelope.event.offset;
    if (envelope.event.type === "exit" || envelope.event.type === "closed") finished.add(id);
    for (const handler of [...(subscribers.get(id) ?? [])]) {
      try { handler.onEvent(envelope.event); } catch { /* isolate consumers */ }
    }
    if (finished.has(id)) scheduleMembershipRefresh();
  };
  stream.onerror = () => {
    if (source !== stream) return;
    lastErrorAt = Date.now();
    const closed = stream.readyState === EventSource.CLOSED;
    notifyError(closed);
    if (!closed) return; // EventSource owns ordinary CONNECTING retries.
    closeSource();
    retryTimer ??= setTimeout(() => { retryTimer = null; openSource(); }, CLOSED_RETRY_MS);
  };
}
function scheduleMembershipRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    closeSource();
    openSource();
  }, MEMBERSHIP_DEBOUNCE_MS);
}
/** Subscribe a terminal to the page's single multiplexed EventSource. */
export function subscribeTerminalEvents(id: string, handlers: TerminalEventHandlers): () => void {
  let set = subscribers.get(id);
  if (!set) {
    set = new Set();
    subscribers.set(id, set);
    // A restarted shell may reuse its tab ID; it starts a new output cursor.
    if (finished.delete(id)) delete cursors[id];
  }
  set.add(handlers);
  scheduleMembershipRefresh();
  return () => {
    const current = subscribers.get(id);
    if (!current) return;
    current.delete(handlers);
    if (current.size === 0) {
      subscribers.delete(id);
      finished.delete(id);
      delete cursors[id];
      scheduleMembershipRefresh();
    }
  };
}
/** Close the page stream while the document is frozen or offline. */
export function pauseTerminalEventStream(): void {
  paused = true;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  closeSource();
}
/** Reopen after resume; force is reserved for a real BFCache restoration. */
export function resumeTerminalEventStream(force = false): void {
  if (paused) paused = false;
  if (force) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    closeSource();
    openSource();
    return;
  }
  const staleConnecting = source?.readyState === EventSource.CONNECTING
    && lastErrorAt > 0 && Date.now() - lastErrorAt >= CONNECTING_STALE_MS;
  if (!source || source.readyState === EventSource.CLOSED || staleConnecting) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    closeSource();
    openSource();
  }
}
