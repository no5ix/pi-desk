import type { SupervisorEvaluationResult } from "./agent-supervisor.ts";

/**
 * The coordinator reads only the evaluator's final JSON decision object. Any human-readable
 * explanation before it belongs to the evaluator's own response and is never worker input.
 */

const MAX_INSTRUCTION_CHARS = 20_000;
const TRUNCATION_MARKER = " […]";
const MIN_SENTENCE_CUT_RATIO = 0.6;

export function readSupervisorIntervention(value: unknown): "stop_run" | "none" {
  return value === "stop_run" ? "stop_run" : "none";
}

function readText(value: unknown, maxChars: number): string {
  return typeof value === "string" && value.trim() ? boundText(value.trim(), maxChars) : "";
}

/** Keep a long worker instruction whole at a sentence or word boundary, and mark every cut. */
function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - TRUNCATION_MARKER.length);
  const window = text.slice(0, budget);
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const char = window[index];
    if (char !== "." && char !== "!" && char !== "?") continue;
    const next = window[index + 1];
    if (next !== undefined && !/\s/.test(next)) continue;
    const end = index + 1;
    if (end >= Math.floor(budget * MIN_SENTENCE_CUT_RATIO)) return window.slice(0, end) + TRUNCATION_MARKER;
    break;
  }
  let cut = budget;
  for (let index = budget - 1; index >= 0; index -= 1) {
    if (/\s/.test(window[index] ?? "")) { cut = index; break; }
  }
  return window.slice(0, cut) + TRUNCATION_MARKER;
}

/**
 * The last balanced JSON object in the text whose shape is a decision, or null.
 * A brace scan respects quoted strings, so braces in the explanation or quoted worker evidence
 * cannot swallow the decision object. The last decision object is the evaluator's final verdict.
 */
export function findDecisionObject(text: string): Record<string, unknown> | null {
  let verdict: Record<string, unknown> | null = null;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth > 0) continue;
        const candidate = text.slice(start, index + 1);
        try {
          const value = JSON.parse(candidate) as unknown;
          if (value && typeof value === "object" && !Array.isArray(value)
            && typeof (value as { decision?: unknown }).decision === "string") {
            verdict = value as Record<string, unknown>;
          }
        } catch {
          // Keep scanning: quoted examples and incomplete drafts are not decisions.
        }
        break;
      }
    }
  }
  return verdict;
}

/**
 * Parse only the machine-readable decision. Explanatory prose is deliberately ignored.
 * A prose-only answer, missing JSON, or unknown decision is not a verdict and cannot be
 * forwarded to the worker as an accidental instruction.
 */
export function parseSupervisorEvaluation(text: string): SupervisorEvaluationResult {
  const value = findDecisionObject(text.trim());
  if (!value) {
    return {
      kind: "none",
      reason: text.trim()
        ? "The evaluator response did not contain a valid JSON decision."
        : "The evaluator printed no answer.",
    };
  }

  const decision = (value.decision as string).trim().toUpperCase();
  if (decision === "CONTINUE") return { kind: "continue" };
  if (decision === "BLOCKED") {
    const prompt = readText(value.prompt, MAX_INSTRUCTION_CHARS);
    return {
      kind: "blocked",
      instruction: prompt || null,
      intervention: readSupervisorIntervention(value.intervention),
    };
  }
  return { kind: "none", reason: "The evaluator returned an unknown decision: " + String(value.decision) + "." };
}
