/**
 * The web process's own view of the OS process table — one bounded read per
 * sample, used only to draw *this process's ancestry* (the gateway and the web
 * launcher that started it, which no other source can name).
 *
 * The rules that keep it from becoming a monitoring problem of its own:
 *
 *  - **One `ps -ax` scan per sample**, and a sample happens at most once per
 *    15 s and only while the Resource page is open (the store serves fresher
 *    from cache). No watcher, no timer, no second poller of its own.
 *  - **Windows has no `ps`.** The read answers `null` with a reason, the
 *    section renders those rows as unavailable, and every other figure keeps
 *    working. Nothing here imports a macOS-only API.
 *  - **A failure is null, never an empty table.** An empty table would draw
 *    "web has no parent"; a null draws "the parent chain was not read".
 *  - The rows are parsed numbers and the executable's name. No environment,
 *    no arguments, no other session's command line crosses this boundary.
 */

import { execFile } from "node:child_process";

export interface PsRow {
  pid: number;
  ppid: number;
  /** Percent of one core, averaged over the process's lifetime (the `ps` semantic). */
  cpuPct: number;
  rssBytes: number;
  comm: string;
}

/** One `ps -ax` scan of the whole table; null when the platform or the spawn says no. */
export function scanProcessTable(timeoutMs = 3000): Promise<PsRow[] | null> {
  if (process.platform === "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: PsRow[] | null) => { if (!settled) { settled = true; resolve(value); } };
    try {
      execFile("/bin/ps", ["-axo", "pid=,ppid=,pcpu=,rss=,comm="], {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 8 << 20,
      }, (error, stdout) => {
        if (error) { done(null); return; }
        const rows: PsRow[] = [];
        for (const line of String(stdout).split("\n")) {
          const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!match) continue;
          rows.push({
            pid: Number(match[1]),
            ppid: Number(match[2]),
            cpuPct: Number(match[3]),
            rssBytes: Number(match[4]) * 1024,
            comm: String(match[5] ?? "").trim().slice(0, 200),
          });
          if (rows.length >= 20_000) break;
        }
        done(rows);
      });
    } catch {
      // A sandboxed host can refuse the spawn **synchronously** (`EPERM` thrown
      // out of `execFile`, no callback). The scan is one row of the dashboard,
      // not its load-bearing part: the refusal is the same news as a failed
      // spawn — the ancestry chain is unavailable with its reason.
      done(null);
    }
  });
}

/**
 * The chain of parents above `startPid`, oldest-first and capped at `maxDepth`:
 * the web process's launcher, the gateway that owns it, and one honest stop
 * when the chain leaves the app (launchd, a terminal, a cycle, a missing row).
 * The scan's rows carry every pid, so the walk is a lookup loop, not a search.
 */
export function ancestryRows(rows: PsRow[], startPid: number, maxDepth = 5): PsRow[] {
  const byPid = new Map<number, PsRow>();
  for (const row of rows) byPid.set(row.pid, row);
  const chain: PsRow[] = [];
  const seen = new Set<number>([startPid]);
  let current = byPid.get(startPid);
  while (current && chain.length < maxDepth) {
    const parent = byPid.get(current.ppid);
    if (!parent || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    chain.push(parent);
    current = parent;
    if (parent.ppid <= 0) break;
  }
  return chain.reverse();
}

/** The app's own name for an ancestry row, read from what `ps` reports as the executable. */
export function labelAncestryRow(row: PsRow): "gateway" | "web-launcher" | "parent" {
  if (row.comm.includes("gateway.mjs")) return "gateway";
  if (row.comm.includes("dev-server.mjs") || row.comm.includes("start-server.mjs")) return "web-launcher";
  return "parent";
}
