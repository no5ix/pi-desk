// Reading token usage out of one session's `.jsonl`, from a byte offset.
//
// pi records usage per *request*, never as a running session total: every
// assistant message carries the `usage` of the call that produced it, and
// compaction, branch summaries and out-of-conversation `usage` entries carry
// their own. So a day's usage is the sum of the records appended that day, and
// reading a file's tail once and remembering where the read stopped is enough —
// the same record is never counted twice, and a rescan costs the new bytes.
//
// Which records count is the rule `lib/usage-breakdown.ts` already uses (it is
// pi's own `getUsageCostBreakdown()`): assistant messages, tool results,
// `usage` entries, compactions and branch summaries. Only `input` and `output`
// are summed here: cache read and cache write are the same tokens re-sent, and
// counting them would inflate a bar for doing nothing.

import { createReadStream } from "node:fs";
import { usageDayKey } from "./dates.ts";

/** Input and output tokens one local day accounts for. */
export interface DayTokens {
  input: number;
  output: number;
}

export interface UsageScanResult {
  /** Local day key -> tokens found in this pass. Days not touched are absent. */
  days: Map<string, DayTokens>;
  /**
   * Byte offset to resume from: the end of the last *complete* line read. A
   * trailing partial line (the writer was mid-append) is left behind, so the
   * next pass reads it whole rather than losing it.
   */
  offset: number;
  /** Usage records read in this pass; 0 for a tail with no model activity. */
  records: number;
  /** Usage records with no usable timestamp, which no day can claim. */
  unattributed: number;
}

type RawRecord = Record<string, unknown>;

const NEWLINE = 0x0a;

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** `usage: {input, output}` in a JSONL line, in the calendar's day terms. */
function addLine(line: string, result: UsageScanResult): void {
  // Cheap gate: a record that carries usage always has the `usage` key in it,
  // and most of a session file's bytes are lines that do not. Skipping
  // `JSON.parse` for those is what makes a first pass over a machine's worth of
  // transcripts cheap. A line whose *text* mentions `"usage"` parses and adds
  // nothing, so the gate can only ever skip a record that has no usage.
  if (!line.includes('"usage"')) return;
  let entry: RawRecord;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    entry = parsed as RawRecord;
  } catch {
    return;
  }
  const usage = usageOf(entry);
  if (!usage) return;
  const input = asNumber(usage.input);
  const output = asNumber(usage.output);
  if (input === 0 && output === 0) return;
  const at = timestampOf(entry, usage);
  if (at === null) {
    result.unattributed += 1;
    return;
  }
  const key = usageDayKey(at);
  const day = result.days.get(key) ?? { input: 0, output: 0 };
  day.input += input;
  day.output += output;
  result.days.set(key, day);
  result.records += 1;
}

interface UsageShape {
  input?: unknown;
  output?: unknown;
}

/**
 * The usage one JSONL record carries, following `lib/usage-breakdown.ts`:
 * an assistant reply, a tool result, a standalone `usage` entry (cache warming),
 * a compaction, a branch summary.
 */
function usageOf(entry: RawRecord): UsageShape | null {
  const type = entry.type;
  if (type === "message") {
    const message = entry.message;
    if (!message || typeof message !== "object") return null;
    const role = (message as RawRecord).role;
    if (role !== "assistant" && role !== "toolResult") return null;
    const usage = (message as RawRecord).usage;
    return usage && typeof usage === "object" ? (usage as UsageShape) : null;
  }
  if (type === "usage" || type === "compaction" || type === "branch_summary") {
    const usage = entry.usage;
    return usage && typeof usage === "object" ? (usage as UsageShape) : null;
  }
  return null;
}

/**
 * When the usage happened. `message.timestamp` is the request's own start in ms
 * and is preferred, as `lib/session-prompts.ts` prefers it; the entry's ISO
 * timestamp is the fallback. A record with neither is counted as unattributed
 * rather than guessed onto today.
 */
function timestampOf(entry: RawRecord, usage: UsageShape): number | null {
  void usage;
  const message = entry.type === "message" ? (entry.message as RawRecord | undefined) : undefined;
  const messageAt = typeof message?.timestamp === "number" && Number.isFinite(message.timestamp)
    ? message.timestamp
    : NaN;
  if (Number.isFinite(messageAt)) return messageAt;
  const parsed = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Usage recorded in `filePath` at bytes [`startOffset`, EOF), plus the offset to
 * resume from.
 *
 * The read is a stream from the offset, split on newline bytes (a UTF-8
 * continuation byte is never `0x0A`, so splitting bytes is safe), and the
 * offset advances by the bytes of each complete line only.
 */
export async function scanUsageTail(filePath: string, startOffset = 0): Promise<UsageScanResult> {
  const result: UsageScanResult = { days: new Map(), offset: startOffset, records: 0, unattributed: 0 };
  // A record spanning several chunks, kept as pieces: concatenating on every
  // chunk would be quadratic on the megabyte-long assistant messages a session
  // file is mostly made of.
  const pieces: Buffer[] = [];
  let pieceBytes = 0;

  const handle = createReadStream(filePath, { start: startOffset, highWaterMark: 64 * 1024 });
  try {
    for await (const raw of handle) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as string);
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(NEWLINE, start);
        if (newline === -1) {
          if (chunk.length > start) {
            pieces.push(chunk.subarray(start));
            pieceBytes += chunk.length - start;
          }
          break;
        }
        const segment = chunk.subarray(start, newline);
        let line: string;
        if (pieces.length > 0) {
          pieces.push(segment);
          line = Buffer.concat(pieces).toString("utf8");
          pieceBytes += segment.length;
          pieces.length = 0;
          // `pieceBytes` covered the whole line, including the segment just consumed.
          result.offset += pieceBytes + 1;
          pieceBytes = 0;
          addLine(line, result);
        } else {
          line = segment.toString("utf8");
          result.offset += segment.length + 1;
          addLine(line, result);
        }
        start = newline + 1;
      }
    }
  } finally {
    handle.destroy();
  }
  return result;
}

/** Usage in a whole file, from the beginning. The cold path of a first scan. */
export function scanSessionUsage(filePath: string): Promise<UsageScanResult> {
  return scanUsageTail(filePath, 0);
}
