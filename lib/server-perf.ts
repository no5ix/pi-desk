/**
 * The server's own perf ring: the same recorder the browser panels use
 * (`lib/perf-marks.ts`), living on `globalThis` so a hot reload does not blank the
 * numbers mid-investigation. Three things were missing from the debug view, all of
 * them named in the same reports: how long a runtime call takes (the socket round
 * trip is invisible while the UI says "loading"), how often the agent event stream
 * opens (a reconnect storm is a rate, and a rate needs a count), and how many
 * events a stream delivered while it lived ("it feels laggy" needs events per
 * second, not a screenshot).
 *
 * `GET /api/agent/debug?perf=1` answers the summary; nothing is printed, logged,
 * sent, or kept beyond the ring, and a mark names a phase and its size, never
 * prompt content, paths outside the workspace, or session text.
 */
import { createPerfRecorder, type PerfRecorder } from "./perf-marks.ts";

const SERVER_PERF_KEY = Symbol.for("pi-desk:server-perf");

export function serverPerf(): PerfRecorder {
  const host = globalThis as typeof globalThis & { [SERVER_PERF_KEY]?: PerfRecorder };
  if (host[SERVER_PERF_KEY]) return host[SERVER_PERF_KEY];
  const created = createPerfRecorder();
  host[SERVER_PERF_KEY] = created;
  return created;
}
