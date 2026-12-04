"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DailyUsageResponse } from "@/lib/usage-daily-types";

// The token chart's read: one request per period, keyed by that period, with a
// small per-tab cache and a strict rule about which answer may land.
//
// Rapid navigation is the case that breaks a chart like this. Week, week, week
// pressed quickly puts three requests on the wire, they can settle out of order,
// and the answer that arrives last is not necessarily the period on screen. So
// every ask takes a monotonic id, only the newest id may set data, and a payload
// is used only when its own `from`/`to` are the period being asked about. Both
// guards are needed: the id drops a late reply, the range check drops a reply
// that belongs to a period the reader has already left.
//
// The cache is a plain per-tab `Map` bounded to the last periods, in the same
// spirit as the calendar's read. A refresh (new usage arrived, the tab became
// visible again) forces `?refresh=1`, so a cached period is never a reason to
// show yesterday's numbers as today's.

const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 24;
const REFRESH_MS = 60_000;
/** The session catalogue and running set change in bursts; one read per burst. */
const DEBOUNCE_MS = 200;

interface CacheEntry {
  data: DailyUsageResponse;
  ts: number;
}

const cache = new Map<string, CacheEntry>();

function cacheTouch(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
}

function cacheStore(key: string, data: DailyUsageResponse): void {
  cache.set(key, { data, ts: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export interface DailyUsageState {
  /** The period on screen, or null while it has no answer yet. */
  data: DailyUsageResponse | null;
  /** The last answer of any period, kept so a reload can be announced quietly. */
  stale: DailyUsageResponse | null;
  failed: boolean;
  /** A read is on the wire for the period on screen. */
  refreshing: boolean;
  /** Ask again now, past the cache: the chart's own refresh. */
  refresh: () => void;
}

export function useDailyUsage(range: { from: number; to: number }, refreshKey: string): DailyUsageState {
  const [data, setData] = useState<DailyUsageResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** The newest ask. A reply to an older ask is dropped, whole. */
  const requestRef = useRef(0);
  const mountedRef = useRef(true);
  const key = `${range.from}:${range.to}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // The hook is leaving: no reply it is owed may land any more.
      requestRef.current += 1;
    };
  }, []);

  const load = useCallback(async (force: boolean) => {
    const id = ++requestRef.current;
    const settled = () => mountedRef.current && id === requestRef.current;
    const hit = cache.get(key);
    if (hit && !force && Date.now() - hit.ts < CACHE_TTL_MS) {
      cacheTouch(key, hit);
      if (settled()) {
        setData(hit.data);
        setFailed(false);
        setRefreshing(false);
      }
      return;
    }
    if (settled()) setRefreshing(true);
    const url = `/api/usage/daily?from=${String(range.from)}&to=${String(range.to)}${force ? "&refresh=1" : ""}`;
    try {
      const response = await fetch(url, { cache: "no-store" });
      const payload = await response.json().catch(() => null) as (DailyUsageResponse & { error?: string }) | null;
      // A list of days, or the reason there is not one — the same guard the task
      // read learned: a payload that is not the shape is a failed read, not a render.
      if (!response.ok || !payload || !Array.isArray(payload.days)) {
        throw new Error(payload?.error ?? `HTTP ${String(response.status)}`);
      }
      cacheStore(key, payload);
      if (settled()) {
        setData(payload);
        setFailed(false);
        setRefreshing(false);
      }
    } catch {
      if (settled()) {
        setFailed(true);
        setRefreshing(false);
      }
    }
  }, [key, range.from, range.to]);

  useEffect(() => {
    const timer = setTimeout(() => void load(false), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [load, refreshKey]);

  useEffect(() => {
    // "Today" grows while the page is open: sessions keep spending tokens.
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  // A payload is the period on screen only when it says so itself.
  const current = data && data.from === range.from && data.to === range.to ? data : null;
  return {
    data: current,
    stale: data,
    failed,
    refreshing,
    refresh: () => void load(true),
  };
}
