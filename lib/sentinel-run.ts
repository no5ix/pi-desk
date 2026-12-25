import { parseSentinelDecision } from "./sentinel-decision.ts";
import type { SentinelDecision } from "./sentinel-decision.ts";

/** The Sentinel session, in the only terms the decision protocol needs. */
export interface SentinelSessionLike {
  readonly sessionId: string;
  isRunning: () => boolean;
  entries: () => unknown[];
  sendPrompt: (brief: string) => void | Promise<unknown>;
}

export type SentinelRunOutcome =
  | { kind: "decision"; decision: SentinelDecision }
  | { kind: "invalid"; reason: string }
  | { kind: "timeout" }
  | { kind: "cancelled" };

function lastAssistantText(entries: unknown[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; message?: { role?: string; content?: unknown } } | null;
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      const content = entry.message.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) return content.filter((b) => (b as { type?: string })?.type === "text").map((b) => (b as { text?: string }).text ?? "").join("");
      return "";
    }
  }
  return "";
}

export async function runSentinelDecisionTurn(
  session: SentinelSessionLike,
  brief: string,
  opts: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<SentinelRunOutcome> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 250;
  const boundary = session.entries().length;
  await session.sendPrompt(brief);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return { kind: "cancelled" };
    if (!session.isRunning() && session.entries().length > boundary) {
      const parsed = parseSentinelDecision(lastAssistantText(session.entries().slice(boundary)));
      return parsed.kind === "decision" ? { kind: "decision", decision: parsed.decision } : { kind: "invalid", reason: parsed.reason };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { kind: "timeout" };
}
