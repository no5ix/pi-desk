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
 *  - **The timer belongs to the sampling, not to the chart.** The chart's range is a *window over
 *    the history*, so `setRange` asks for a history window and nothing else: it never recreates the
 *    polling effect, never aborts the beat in flight, and never makes the server sample the meters
 *    again. That is why `beat` reads no range and the polling effect's dependencies are the two
 *    stable callbacks, with the range held in a ref the history read consults.
 *  - **One request of each kind at a time.** A beat that arrives with a snapshot request in flight
 *    is skipped, not stacked, and the same for the history read — on HTTP/1.1 with six connections
 *    per origin, a dashboard that stacks its own requests is a dashboard that starves the session it
 *    is watching.
 *  - **The newest range wins.** A range switch abandons the answer of the range it replaced (a
 *    monotonic ask id, plus the abort), so an old window can never paint over a new one.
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
 *    samples at once, so the page is live on the first beat. While stopped, a range change is a
 *    window over the samples the page already holds — a stopped page asks the server for nothing.
 *
 * The editor metrics are read here, not from the server: Monaco's model registry is a browser
 * registry, so the page is the only place that can name those numbers (`lib/resource-monitor/client-metrics.ts`).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  RESOURCE_DEFAULT_RANGE,
  RESOURCE_HISTORY_MAX_POINTS,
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

/** What the last history read says about its own window, for the chart's "history began at" line. */
export interface ResourceHistoryMeta {
  range: ResourceRangeId;
  /** The window the server answered, in ms. */
  windowMs: number;
  /** The per-point step of the points it answered with (a wide window is downsampled). */
  resolutionMs: number;
  /** The oldest point it answered with — where this history begins. */
  oldestAt: number | null;
  /** Samples the store dropped for its bounds, so the page can name the missing interval. */
  truncatedBefore: number | null;
}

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
  /** The window the chart's points came from, as the last history read reported it. */
  historyMeta: ResourceHistoryMeta | null;
  /** True while the reader's own "Sample now" beat is in flight, so the click answers visibly. */
  refreshing: boolean;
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

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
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
  const [historyMeta, setHistoryMeta] = useState<ResourceHistoryMeta | null>(null);
  const [currentRange, setRangeState] = useState<ResourceRangeId>(initialRange);
  const [paused, setPausedState] = useState(false);
  // The click's own answer. Only a forced beat ("Sample now") sets it: the page's 15 s cadence is
  // not news the reader asked for, and a spinner that fires by itself would say nothing.
  const [refreshing, setRefreshing] = useState(false);

  // A beat in flight, and the abort for the page's teardown.
  const inFlightRef = useRef<AbortController | null>(null);
  // The history read has its own in-flight slot, so a range switch (which reads history only) never
  // disturbs a snapshot request, and a beat never stacks a second window read.
  const historyInFlightRef = useRef<AbortController | null>(null);
  // The newest history ask. An answer is applied only while it is still the newest, so a response
  // for the range the reader left cannot arrive late and overwrite the range they chose.
  const historyAskRef = useRef(0);
  // The range, read by the history request. A ref, because the request must not depend on a render's
  // value: that dependency is what used to rebuild the polling effect on every range change.
  const rangeRef = useRef<ResourceRangeId>(initialRange);
  // The pause is read by the timer's tick, which must never hold a stale render's value.
  const pausedRef = useRef(false);
  const mountedRef = useRef(true);
  const lastSuccessRef = useRef<number | null>(null);
  const pidRef = useRef<number | null>(null);

  const markFailure = useCallback((reason: string) => {
    if (!mountedRef.current) return;
    // The snapshot on screen is the truth of the last beat that worked; the label says how old it is.
    const age = lastSuccessRef.current ? Date.now() - lastSuccessRef.current : Number.POSITIVE_INFINITY;
    setError(reason);
    setState(age > RESOURCE_STALE_AFTER_MS ? "stale" : "error");
  }, []);

  /**
   * The chart's window. The range is read from a ref, so this callback never changes identity: a
   * range switch asks for a new window and leaves the polling timer, the snapshot request and the
   * server's sampling cadence exactly where they were.
   */
  const loadHistory = useCallback(async () => {
    if (historyInFlightRef.current) return;
    const controller = new AbortController();
    historyInFlightRef.current = controller;
    const ask = ++historyAskRef.current;
    try {
      const response = await fetch(`/api/resources/history?range=${rangeRef.current}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(describeError(null, response));
      const payload = (await response.json()) as ResourceHistoryResponse;
      if (!mountedRef.current) return;
      if (ask !== historyAskRef.current) return;
      // The page's held history belongs to a process. A pid change means the samples on the other
      // side of it describe a process that is gone, so the series restarts with the new one and the
      // chart draws a gap where the old one ends — never a slope across a death.
      const previousPid = pidRef.current;
      setHistory((previous) => (previousPid !== null && previousPid !== payload.pid ? payload.points : mergeSeries(previous, payload.points)));
      pidRef.current = payload.pid;
      setHistoryPid(payload.pid);
      setHistoryMeta({
        range: payload.range ?? rangeRef.current,
        windowMs: payload.windowMs,
        resolutionMs: payload.resolutionMs,
        oldestAt: payload.oldestAt,
        truncatedBefore: payload.truncatedBefore,
      });
      setError(null);
      setState("live");
    } catch (caught) {
      if (!mountedRef.current || isAbort(caught)) return;
      if (ask !== historyAskRef.current) return;
      markFailure(describeError(caught, null));
    } finally {
      if (historyInFlightRef.current === controller) historyInFlightRef.current = null;
    }
  }, [markFailure]);

  /**
   * One beat of the meters: the snapshot, and the page's own editor registries. It reads no range,
   * so it is the same function for the life of the page and the interval that calls it is stable.
   */
  const beat = useCallback(async (options: { force?: boolean } = {}) => {
    if (inFlightRef.current) return;
    const forced = options.force === true;
    if (forced) setRefreshing(true);
    const controller = new AbortController();
    inFlightRef.current = controller;
    try {
      const snapshotResponse = await fetch(`/api/resources${options.force ? "?fresh=1" : ""}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!snapshotResponse.ok) throw new Error(describeError(null, snapshotResponse));
      const snapshotPayload = (await snapshotResponse.json()) as ResourceSnapshotResponse;
      if (!mountedRef.current) return;
      // Read the page's own registries once per beat, next to the response they accompany.
      setEditors(readClientEditorMetrics());
      setSnapshot(snapshotPayload);
      setServerPid(snapshotPayload.server.pid);
      setServerStartedAt(snapshotPayload.server.startedAt);
      const at = Date.now();
      lastSuccessRef.current = at;
      setLastSuccessAt(at);
      setError(null);
      setState("live");
      // The chart rides the same beat: the window advances with the sample, so there is no second
      // timer and no second reason to ask the server for anything.
      void loadHistory();
    } catch (caught) {
      if (!mountedRef.current || isAbort(caught)) return;
      markFailure(describeError(caught, null));
    } finally {
      if (inFlightRef.current === controller) inFlightRef.current = null;
      if (forced && mountedRef.current) setRefreshing(false);
    }
  }, [loadHistory, markFailure]);

  const setPaused = useCallback((next: boolean) => {
    if (pausedRef.current === next) return;
    pausedRef.current = next;
    setPausedState(next);
    if (next) {
      // Stopped means stopped: a request already in flight is called off, and the snapshot the page
      // already holds is the reading it keeps, stamped with the beat that produced it.
      for (const controller of [inFlightRef.current, historyInFlightRef.current]) {
        controller?.abort();
      }
      inFlightRef.current = null;
      historyInFlightRef.current = null;
    } else {
      void beat();
    }
  }, [beat]);

  const togglePaused = useCallback(() => setPaused(!pausedRef.current), [setPaused]);

  const setRange = useCallback((next: ResourceRangeId) => {
    if (rangeRef.current === next) return;
    rangeRef.current = next;
    setRangeState(next);
    // A range change is a chart window, never a resource sample: it reads the store's history and
    // touches no meter. The answer for the range the reader left is abandoned (aborted, and ignored
    // by the ask id), and a stopped page asks for nothing — it redraws from the samples it holds.
    const pending = historyInFlightRef.current;
    historyInFlightRef.current = null;
    pending?.abort();
    if (!pausedRef.current) void loadHistory();
  }, [loadHistory]);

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
      for (const controller of [inFlightRef.current, historyInFlightRef.current]) {
        controller?.abort();
      }
      inFlightRef.current = null;
      historyInFlightRef.current = null;
    };
  }, [beat, loadHistory]);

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
    historyMeta,
    refreshing,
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
 * as far as the page's. Bounded by the bound on one response: the page never keeps more than
 * `RESOURCE_HISTORY_MAX_POINTS` points, oldest first, so switching to a wider range costs the page
 * the chart's own drawing, never a copy of the server's ring.
 */
function mergeSeries(held: ResourceHistoryPoint[], incoming: ResourceHistoryPoint[]): ResourceHistoryPoint[] {
  if (held.length === 0) return incoming;
  const byTime = new Map<number, ResourceHistoryPoint>();
  for (const point of held) byTime.set(point.at, point);
  for (const point of incoming) byTime.set(point.at, point);
  const merged = [...byTime.values()].sort((a, b) => a.at - b.at);
  return merged.length > RESOURCE_HISTORY_MAX_POINTS
    ? merged.slice(merged.length - RESOURCE_HISTORY_MAX_POINTS)
    : merged;
}
