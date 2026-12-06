import { isValidLivenessHolder } from "./session-liveness";
import { describeStreamClient, type StreamClient } from "./stream-client";

/**
 * Open terminal, file-watch and app-event streams with the page that opened them, for the
 * Debug panel's connected pages; an agent's own streams are listed by
 * lib/agent-event-stream.ts. Each
 * takes a connection of the browser's HTTP/1.1 pool, so the panel counts them per page with the
 * agent's. Labels only, as there: nothing decides access by them. Server only.
 *
 * Route handlers are bundled into separate module graphs, each with its own copy of this module
 * (see lib/file-watch-registry.ts): Symbol.for + globalThis shares one registry.
 */

export type PageStreamKind =
  | "terminal"
  | "file-watch"
  | "dir:watch"
  | "app-events"
  | "git"
  // The four per-page feeds the shared app-events stream superseded for the browser, and
  // which e2e, phone and panel clients still open. Registered so their backlog is a number
  // in `streams.queued`: an unregistered stream reports 0 bytes, and a store the meter
  // cannot name is a store the valve cannot release.
  | "agent-running"
  | "background-tasks"
  | "background-tasks-running"
  | "scheduled-tasks";

export interface PageStreamLabel extends StreamClient {
  kind: PageStreamKind;
  /** The page id the stream was opened with (`?holder=`); null for an older page. */
  holder: string | null;
  /** Queued bytes awaiting this connection, when the route reports them. */
  queuedBytes?: () => number;
}

const PAGE_STREAM_REGISTRY: symbol = Symbol.for("pi-web:page-streams");

function pageStreams(): Set<PageStreamLabel> {
  const store = globalThis as Record<symbol, unknown>;
  const existing = store[PAGE_STREAM_REGISTRY];
  if (existing instanceof Set) return existing as Set<PageStreamLabel>;
  const created = new Set<PageStreamLabel>();
  store[PAGE_STREAM_REGISTRY] = created;
  return created;
}

/** The stream's page and client, from its request's `?holder=` and headers. */
export function pageStreamLabel(kind: PageStreamKind, request: Request): PageStreamLabel {
  const holder = new URL(request.url).searchParams.get("holder");
  return { kind, holder: isValidLivenessHolder(holder) ? holder : null, ...describeStreamClient(request.headers) };
}

/** Lists one open stream until the returned release runs; releasing again does nothing.
 *
 * `meter` reports the stream's queued bytes so the memory meter can name an SSE
 * backlog that belongs to no agent conversation (`lib/server-memory.ts`). Without
 * it a stream's queue is invisible: the meter reported 0 bytes for every
 * non-agent stream while one of them grew a dev server into a `SIGABRT`. */
export function registerPageStream(label: PageStreamLabel, meter?: () => number): () => void {
  const entry = { ...label, queuedBytes: meter };
  const streams = pageStreams();
  streams.add(entry);
  return () => {
    streams.delete(entry);
  };
}

export function listPageStreams(): PageStreamLabel[] {
  return [...pageStreams()].map((entry) => ({ kind: entry.kind, holder: entry.holder, address: entry.address, client: entry.client }));
}

/** Queued bytes per open page stream, for the meter. A stream without a meter counts 0. */
export function listPageStreamQueues(): { kind: PageStreamKind; queuedBytes: number }[] {
  const out: { kind: PageStreamKind; queuedBytes: number }[] = [];
  for (const entry of pageStreams()) {
    let bytes = 0;
    try {
      bytes = entry.queuedBytes?.() ?? 0;
    } catch {
      // A meter must never be the reason a debug read fails.
      bytes = 0;
    }
    out.push({ kind: entry.kind, queuedBytes: Math.max(0, bytes) });
  }
  return out;
}
