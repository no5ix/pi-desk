"use client";

// The app's live view of the conversation's background tasks, for the controls that are not the
// card: the composer's stop disc and the sidebar's running mark.
//
// The card has its own client (`useBackgroundTasks`), which leases, lists and streams. This one
// carries only what the whole application needs to know: how many tasks the extension says are
// running in each conversation it is holding. The frames come from the server's index, which is
// written by the extensions' own change frames — so a task that starts in pi's CLI with `/bg`
// moves the composer's disc and the sidebar's mark within a frame, with no polling.
//
// One topic of the browser's one shared app-events stream (lib/app-events/bus.ts):
// `openSharedEventStreamHandle` under the hood, a `pi-web:*` name, one leader per
// browser — together with the running set and the scheduled changes, so the three
// streams that carry app-wide news no longer take three of the six HTTP/1.1 connections
// a browser allows per host. A fetch for the first paint, and a reconnect when the tab
// returns or the network does (the bus registers those).

import { useCallback, useEffect, useMemo, useState } from "react";
import { subscribeAppEvent } from "@/lib/app-events/bus";
import {
  projectCounts as projectCountsOf,
  runningBySession as runningBySessionOf,
  runningCountsFromSessions as toCounts,
  type BackgroundTasksRunningCounts as RunningCounts,
} from "@/lib/background-tasks/running-view";
import { fetchWithDeadline, PANEL_READ_TIMEOUT_MS } from "@/lib/fetch-timeout";

interface RunningFrame {
  type?: string;
  sessions?: Record<string, { running?: number; unseenFailed?: number; cwd?: string | null }>;
}

export function useBackgroundTasksRunning(): {
  /** `{ sessionId: { running, unseenFailed, cwd } }`, only for conversations with news. */
  counts: Record<string, RunningCounts>;
  /** The same numbers for the sidebar's rows: `{ sessionId: runningCount }`. */
  runningBySession: Record<string, number>;
  runningIn: (sessionId: string | null | undefined) => number;
  unseenFailedIn: (sessionId: string | null | undefined) => number;
  /**
   * The folder's numbers: the sum over every live conversation of one folder.
   *
   * Kept for a control that asks the folder-wide question. The title row's chip is not one: the
   * card it opens answers for a single conversation, so a folder sum on the chip was a number the
   * reader could not check where the control pointed — `1` breathing above a card that said "No
   * background tasks". The chip wears `runningIn`/`unseenFailedIn` for the conversation on screen.
   */
  projectCounts: (cwd: string | null | undefined) => { running: number; unseenFailed: number };
} {
  const [counts, setCounts] = useState<Record<string, RunningCounts>>({});

  useEffect(() => {
    let mounted = true;
    // The first paint is a nicety, and it is one of the reads queued behind the page's
    // long-lived streams: asked without a deadline it can sit for minutes (measured) and the
    // chip shows nothing while the frame stream it feeds has already answered.
    void fetchWithDeadline("/api/background-tasks/running", PANEL_READ_TIMEOUT_MS)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { sessions?: RunningFrame["sessions"] } | null) => {
        if (mounted && data) setCounts(toCounts(data.sessions));
      })
      .catch(() => {
        // The first paint is a nicety; the stream is the truth.
      });
    const release = subscribeAppEvent("backgroundTasks", {
      onEvent: (frame) => {
        const data = frame as RunningFrame;
        if (!mounted || data?.type !== "running" || !data.sessions) return;
        setCounts(toCounts(data.sessions));
      },
    });
    return () => {
      mounted = false;
      release();
    };
  }, []);

  const runningIn = useCallback(
    (sessionId: string | null | undefined) => (sessionId ? counts[sessionId]?.running ?? 0 : 0),
    [counts],
  );
  const unseenFailedIn = useCallback(
    (sessionId: string | null | undefined) => (sessionId ? counts[sessionId]?.unseenFailed ?? 0 : 0),
    [counts],
  );
  const projectCounts = useCallback(
    (cwd: string | null | undefined) => projectCountsOf(counts, cwd),
    [counts],
  );
  // The same numbers for the sidebar's rows, as a plain `{ sessionId: runningCount }` map: the
  // row wears a mark and a count in its tooltip, and asks for its own conversation
  // (components/BackgroundTasksRunningContext.tsx).
  const runningBySession = useMemo(() => runningBySessionOf(counts), [counts]);

  return { counts, runningBySession, runningIn, unseenFailedIn, projectCounts };
}
