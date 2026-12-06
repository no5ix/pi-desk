"use client";

/**
 * The Resource dashboard's client: one timer, two requests per beat, nothing kept that the page
 * does not draw.
 *
 * The cadence belongs to the server (`RESOURCE_REFRESH_INTERVAL_MS`), and the server samples at
 * most that often whatever the number of tabs, so this hook's cost is one HTTP read per beat per
 * tab. The rules it has to keep:
 *
 *  - **The timer is the page's.** It starts on mount and is cleared on unmount; a tab in the
 *    background stops polling and a tab made visible samples at once. A timer that outlived the
 *    page is the leak this dashboard would be most ashamed of.
 *  - **A request is one at a time.** A beat that arrives with a request in flight is skipped, not
 *    stacked — on HTTP/1.1 with six connections per origin, a dashboard that stacks its own
 *    requests is a dashboard that starves the session it is watching.
 *  - **A failed beat is news, not a reset.** The last snapshot stays on screen with its timestamp,
 *    and the freshness label goes to *stale*, which is the honest reading of "the monitor stopped
 *    answering" — distinct from a metric the app never collected.
 *  - **A server restart is a gap, not a slope.** The snapshot carries the server's pid and start
 *    time; a change in either means the history on the other side of it describes a dead process,
 *    and the chart breaks there.
 *  - **Stopping the polling is the reader's, and it is not leaving the page.** The header's Stop
 *    switch silences the timer and the visible-tab sample and keeps the last snapshot on screen with
 *    the freshness label saying *paused*: a reader who wants the meters to stop moving does not want
 *    to lose the reading they are looking at, and closing is the sidebar's job. Starting it again
 *    samples at once, so the page is live on the first beat.
 *
 * The editor metrics are read here, not from the server: Monaco's model registry is a browser
 * registry, so the page is the only place that can name those numbers (`lib/resource-monitor/client-metrics.ts`).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  RESOURCE_DEFAULT_RANGE,
  RESOURCE_HISTORY_MAX_SAMPLES,
  RESOURCE_REFRESH_INTERVAL_MS,
  type ResourceHistoryPoint,
  type ResourceHistoryResponse,
  type ResourceRangeId,
  type ResourceSnapshotResponse,
} from "@/lib/resource-monitor/protocol.ts";
import { readClientEditorMetrics, type ClientEditorMetrics } from "@/lib/resource-monitor/client-metrics.ts";

/** A snapshot older than this many intervals is called stale. Three beats of silence. */
export const RESOURCE_STALE_AFTER_MS = RESOURCE_REFRESH_INTERVAL_MS * 3;

export type ResourceFetchState = "loading" | "live" | "stale" | "error";

export interface ResourceMonitorState {
  snapshot: ResourceSnapshotResponse | null;
  history: ResourceHistoryPoint[];
  /** The page's own editor numbers, keyed by the history point's `at` they were read at. */
  editors: ClientEditorMetrics | null;
  state: ResourceFetchState;
  /** Why a beat failed, in the words the page prints. */
  error: string | null;
  /** The last successful beat, and how the page labels its age. */
  lastSuccessAt: number | null;
  /** The server process the history belongs to. A pid change is the chart's gap. */
  serverPid: number | null;
  serverStartedAt: number | null;
  historyPid: number | null;
  refresh: () => void;
  setRange: (range: ResourceRangeId) => void;
  range: ResourceRangeId;
  /** True while the reader has stopped the page's polling. The snapshot stays on screen. */
  paused: boolean;
  setPaused: (paused: boolean) => void;
  togglePaused: () => void;
}

function describeError(error: unknown, response: Response | null): string {
  if (response) return `the server answered ${response.status}`;
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  return error instanceof Error ? error.message : String(error);
}

export function useResourceMonitor(initialRange: ResourceRangeId = RESOURCE_DEFAULT_RANGE): ResourceMonitorState {
  const [snapshot, setSnapshot] = useState<ResourceSnapshotResponse | null>(null);
  const [history, setHistory] = useState<ResourceHistoryPoint[]>([]);
  const [editors, setEditors] = useState<ClientEditorMetrics | null>(null);
  const [state, setState] = useState<ResourceFetchState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const [serverPid, setServerPid] = useState<number | null>(null);
  const [serverStartedAt, setServerStartedAt] = useState<number | null>(null);
  const [historyPid, setHistoryPid] = useState<number | null>(null);
  const [currentRange, setRange] = useState<ResourceRangeId>(initialRange);
  const [paused, setPausedState] = useState(false);

  // A beat in flight, and the abort for the page's teardown.
  const inFlightRef = useRef<AbortController | null>(null);
  // The pause is read by the timer's tick, which must never hold a stale render's value.
  const pausedRef = useRef(false);
  const mountedRef = useRef(true);
  const lastSuccessRef = useRef<number | null>(null);
  const pidRef = useRef<number | null>(null);

  const beat = useCallback(async (options: { force?: boolean } = {}) => {
    if (inFlightRef.current) return;
    const controller = new AbortController();
    inFlightRef.current = controller;
    try {
      const snapshotResponse = await fetch(`/api/resources${options.force ? "?fresh=1" : ""}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const historyResponse = await fetch(`/api/resources/history?range=${currentRange}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!snapshotResponse.ok || !historyResponse.ok) {
        throw new Error(describeError(null, snapshotResponse.ok ? historyResponse : snapshotResponse));
      }
      const snapshotPayload = (await snapshotResponse.json()) as ResourceSnapshotResponse;
      const historyPayload = (await historyResponse.json()) as ResourceHistoryResponse;
      if (!mountedRef.current) return;
      // Read the page's own registries once per beat, next to the responses they accompany.
      setEditors(readClientEditorMetrics());
      setSnapshot(snapshotPayload);
      // The page's held history belongs to a process. A pid change means the samples on the other
      // side of it describe a process that is gone, so the series restarts with the new one and the
      // chart draws a gap where the old one ends — never a slope across a death.
      const previousPid = pidRef.current;
      if (previousPid !== null && previousPid !== historyPayload.pid) {
        setHistory(historyPayload.points);
      } else {
        setHistory((previous) => mergeSeries(previous, historyPayload.points));
      }
      pidRef.current = historyPayload.pid;
      setHistoryPid(historyPayload.pid);
      setServerPid(snapshotPayload.server.pid);
      setServerStartedAt(snapshotPayload.server.startedAt);
      const at = Date.now();
      lastSuccessRef.current = at;
      setLastSuccessAt(at);
      setError(null);
      setState("live");
    } catch (caught) {
      if (!mountedRef.current) return;
      if (caught instanceof Error && caught.name === "AbortError") return;
      // The snapshot on screen is the truth of the last beat that worked; the label says how old it is.
      const age = lastSuccessRef.current ? Date.now() - lastSuccessRef.current : Number.POSITIVE_INFINITY;
      setError(describeError(caught, null));
      setState(age > RESOURCE_STALE_AFTER_MS ? "stale" : "error");
    } finally {
      if (inFlightRef.current === controller) inFlightRef.current = null;
    }
  }, [currentRange]);

  const setPaused = useCallback((next: boolean) => {
    if (pausedRef.current === next) return;
    pausedRef.current = next;
    setPausedState(next);
    if (next) {
      // Stopped means stopped: a beat already in flight is called off, and the snapshot the page
      // already holds is the reading it keeps, stamped with the beat that produced it.
      inFlightRef.current?.abort();
      inFlightRef.current = null;
    } else {
      void beat();
    }
  }, [beat]);

  const togglePaused = useCallback(() => setPaused(!pausedRef.current), [setPaused]);

  useEffect(() => {
    mountedRef.current = true;
    void beat({ force: true });
    const timer = setInterval(() => {
      // A stopped page asks for nothing, and a hidden tab is not a viewer: the page asks for nothing
      // until it is seen again.
      if (pausedRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void beat();
    }, RESOURCE_REFRESH_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible" && !pausedRef.current) void beat();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      inFlightRef.current?.abort();
      inFlightRef.current = null;
    };
  }, [beat]);

  return {
    snapshot,
    history,
    editors,
    state,
    error,
    lastSuccessAt,
    serverPid,
    serverStartedAt,
    historyPid,
    // "Sample now" is the reader's own hand on the page: a stopped page samples when it is asked to,
    // and stays stopped.
    refresh: () => void beat({ force: true }),
    range: currentRange,
    setRange,
    paused,
    setPaused,
    togglePaused,
  };
}

/**
 * The server answers a window of its ring; the page keeps what it already has, so a chart keeps
 * drawing across a range switch and across the beat where the server's window has not reached back
 * as far as the page's. Bounded by the server's own bound: the page never keeps more than
 * `RESOURCE_HISTORY_MAX_SAMPLES` points, oldest first.
 */
function mergeSeries(held: ResourceHistoryPoint[], incoming: ResourceHistoryPoint[]): ResourceHistoryPoint[] {
  if (held.length === 0) return incoming;
  const byTime = new Map<number, ResourceHistoryPoint>();
  for (const point of held) byTime.set(point.at, point);
  for (const point of incoming) byTime.set(point.at, point);
  const merged = [...byTime.values()].sort((a, b) => a.at - b.at);
  return merged.length > RESOURCE_HISTORY_MAX_SAMPLES
    ? merged.slice(merged.length - RESOURCE_HISTORY_MAX_SAMPLES)
    : merged;
}
