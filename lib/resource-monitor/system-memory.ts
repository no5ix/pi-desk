/**
 * The machine's memory, as far as this process is allowed to see it.
 *
 * Node has no "system memory in use" call. `os.totalmem()` is a real number and always available;
 * everything past it depends on the platform, and the honest answer on macOS is "not available
 * from a Node process without a native binding". So:
 *
 *  - **total** — measured, everywhere (`os.totalmem()`).
 *  - **linux** — `/proc/meminfo`'s `MemTotal` and `MemAvailable` (the kernel's own estimate of what
 *    a start-now allocation has, which is what "available" means here). One bounded read of the
 *    head of a small procfs file, on the sample's cadence, cached.
 *  - **macOS / Windows / anything else** — total only. `used`, `free` and the percentage are
 *    reported `unavailable`, and the card says so. They are **not** derived from this process's RSS:
 *    a process's resident bytes are not the machine's used bytes, and the app's dashboard printing
 *    that as system usage is the misleading-zero failure in a chart's clothing.
 *
 * No subprocess is spawned. `sysctl hw.memsize`/`vm_stat` would give macOS the numbers, and
 * spawning a shell for a dashboard poll is the "expensive instrumentation for a card" the task
 * rules out — and it is a fork-exec on the app's hot path every 15 s, on every machine that has
 * the page open.
 */

import { totalmem } from "node:os";
import { readFile } from "node:fs/promises";
import type { SystemMemory } from "./protocol.ts";

const MEMINFO_PATH = "/proc/meminfo";
const KB = 1024;

export interface SystemMemoryReading {
  /** Platform, as `process.platform` names it — the footnote the card prints. */
  platform: string;
  /** Total physical memory, measured. Always available. */
  totalBytes: number;
  /** Used bytes (`MemTotal - MemAvailable`), where the platform reports it. */
  usedBytes: number | null;
  /** The platform's own available figure, where it reports one. */
  availableBytes: number | null;
  /** Where this reading came from. */
  source: string;
  /** Why there is no used/free pair, in the words the card prints. */
  unavailableReason?: string;
}

/** Parse a `/proc/meminfo` body. Exported for the test, which does not need a Linux box. */
export function parseMemInfo(text: string): { totalKb: number | null; availableKb: number | null } {
  let totalKb: number | null = null;
  let availableKb: number | null = null;
  for (const line of text.split("\n").slice(0, 40)) {
    const [key, rest] = line.split(":");
    if (key !== "MemTotal" && key !== "MemAvailable") continue;
    const value = Number.parseInt((rest ?? "").trim(), 10);
    if (!Number.isFinite(value) || value < 0) continue;
    if (key === "MemTotal") totalKb = value;
    else availableKb = value;
    if (totalKb !== null && availableKb !== null) break;
  }
  return { totalKb, availableKb };
}

/** Read the machine once. Never throws: a platform with no source reads as total-only. */
export async function readSystemMemory(): Promise<SystemMemoryReading> {
  const platform = process.platform;
  const total = totalmem();
  if (platform !== "linux") {
    return {
      platform,
      totalBytes: total,
      usedBytes: null,
      availableBytes: null,
      source: "os.totalmem()",
      unavailableReason:
        platform === "darwin"
          ? "macOS exposes no system memory to a Node process without a native binding; this app does not spawn `vm_stat` for a poll"
          : `no system memory source for ${platform}`,
    };
  }
  try {
    // The file is procfs and small; the slice bounds a platform that answers something else.
    const text = await readFile(MEMINFO_PATH, "utf8");
    const { totalKb, availableKb } = parseMemInfo(text.slice(0, 4096));
    if (totalKb === null && availableKb === null) {
      return {
        platform,
        totalBytes: total,
        usedBytes: null,
        availableBytes: null,
        source: "os.totalmem()",
        unavailableReason: "/proc/meminfo answered no MemTotal or MemAvailable",
      };
    }
    const totalBytes = totalKb !== null ? totalKb * KB : total;
    const availableBytes = availableKb !== null ? availableKb * KB : null;
    return {
      platform,
      totalBytes,
      availableBytes,
      usedBytes: availableBytes === null ? null : Math.max(0, totalBytes - availableBytes),
      source: "/proc/meminfo (MemTotal, MemAvailable)",
      unavailableReason: availableBytes === null ? "MemAvailable is not reported by this kernel" : undefined,
    };
  } catch (error) {
    return {
      platform,
      totalBytes: total,
      usedBytes: null,
      availableBytes: null,
      source: "os.totalmem()",
      unavailableReason: `/proc/meminfo unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** The same reading, in the card's shape. */
export function toSystemMemoryMetric(reading: SystemMemoryReading): SystemMemory {
  const percent = reading.usedBytes !== null && reading.totalBytes > 0
    ? Math.min(100, Math.max(0, Math.round((reading.usedBytes / reading.totalBytes) * 100)))
    : null;
  return {
    total: { value: reading.totalBytes, state: "measured", unit: "bytes", source: reading.source },
    used: reading.usedBytes === null
      ? { value: null, state: "unavailable", unit: "bytes", source: reading.source, note: reading.unavailableReason }
      : { value: reading.usedBytes, state: "measured", unit: "bytes", source: reading.source, note: "MemTotal − MemAvailable" },
    free: reading.availableBytes === null
      ? { value: null, state: "unavailable", unit: "bytes", source: reading.source, note: reading.unavailableReason }
      : { value: reading.availableBytes, state: "measured", unit: "bytes", source: reading.source, note: "MemAvailable — what a start-now allocation has" },
    percentUsed: percent === null
      ? { value: null, state: "unavailable", unit: "percent", source: reading.source, note: reading.unavailableReason }
      : { value: percent, state: "measured", unit: "percent", source: reading.source },
    source: reading.source,
  };
}
