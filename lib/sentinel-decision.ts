/** Strict Sentinel decision parsing. Free-form prose is never approval. */
export type SentinelDecisionValue = "approve" | "deny";
export interface SentinelDecision { decision: SentinelDecisionValue; reason: string; }

export type SentinelDecisionParse =
  | { kind: "decision"; decision: SentinelDecision }
  | { kind: "invalid"; reason: string };

export function parseSentinelDecision(text: unknown): SentinelDecisionParse {
  if (typeof text !== "string" || !text.trim()) return { kind: "invalid", reason: "empty-response" };
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return { kind: "invalid", reason: "no-json-object" };
  let parsed: unknown;
  try { parsed = JSON.parse(candidate.slice(start, end + 1)); } catch { return { kind: "invalid", reason: "invalid-json" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "invalid", reason: "not-an-object" };
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 2 || !keys.includes("decision") || !keys.includes("reason")) return { kind: "invalid", reason: "unexpected-fields" };
  const { decision, reason } = parsed as { decision?: unknown; reason?: unknown };
  if (decision !== "approve" && decision !== "deny") return { kind: "invalid", reason: "unknown-decision" };
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) return { kind: "invalid", reason: "bad-reason" };
  return { kind: "decision", decision: { decision, reason: reason.trim() } };
}
