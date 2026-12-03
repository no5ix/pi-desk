/**
 * Lightweight same-session task supervision.
 *
 * The supervisor never loads a second model or copies a transcript into another session.
 * It asks the existing session to audit its own task and continue until it emits an explicit
 * completion or blocked marker. State is deliberately bounded and process-local: session
 * history remains the durable source of truth.
 */

export const SUPERVISOR_COMPLETE_MARKER = "[PI_SUPERVISOR_COMPLETE]";
export const SUPERVISOR_BLOCKED_MARKER = "[PI_SUPERVISOR_BLOCKED]";
export const DEFAULT_SUPERVISOR_MAX_ATTEMPTS = 5;

const attempts = new Map<string, number>();
const MAX_TRACKED_SESSIONS = 200;

export function supervisorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_WEB_SUPERVISOR !== "0" && env.PI_WEB_SUPERVISOR !== "false";
}

export function supervisorMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS);
  return Number.isInteger(value) && value > 0 && value <= 20
    ? value
    : DEFAULT_SUPERVISOR_MAX_ATTEMPTS;
}

export function lastAssistantText(entries: unknown[]): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as {
      type?: unknown;
      message?: { role?: unknown; content?: unknown };
    } | null;
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((block): block is { type: string; text: string } =>
          Boolean(block && typeof block === "object"
            && (block as { type?: unknown }).type === "text"
            && typeof (block as { text?: unknown }).text === "string"))
        .map((block) => block.text)
        .join("\n");
    }
  }
  return "";
}

export type SupervisorDecision =
  | { kind: "complete" }
  | { kind: "blocked" }
  | { kind: "continue"; attempt: number }
  | { kind: "exhausted"; attempts: number }
  | { kind: "skip" };

export function decideSupervision(
  sessionId: string,
  outcome: "done" | "failed" | "aborted",
  assistantText: string,
  maxAttempts = DEFAULT_SUPERVISOR_MAX_ATTEMPTS,
): SupervisorDecision {
  if (outcome === "aborted") {
    attempts.delete(sessionId);
    return { kind: "skip" };
  }
  if (assistantText.includes(SUPERVISOR_COMPLETE_MARKER)) {
    attempts.delete(sessionId);
    return { kind: "complete" };
  }
  if (assistantText.includes(SUPERVISOR_BLOCKED_MARKER)) {
    attempts.delete(sessionId);
    return { kind: "blocked" };
  }
  const attempt = (attempts.get(sessionId) ?? 0) + 1;
  if (attempt > maxAttempts) {
    attempts.delete(sessionId);
    return { kind: "exhausted", attempts: maxAttempts };
  }
  attempts.delete(sessionId);
  attempts.set(sessionId, attempt);
  while (attempts.size > MAX_TRACKED_SESSIONS) {
    attempts.delete(attempts.keys().next().value as string);
  }
  return { kind: "continue", attempt };
}

export function buildSupervisorPrompt(attempt: number, maxAttempts: number): string {
  return [
    "Pi Supervisor: your previous turn ended, but the task has not yet been independently marked complete.",
    "Review the original user request and the work already present in this conversation.",
    "Inspect the actual files and Git state where relevant; do not rely only on your previous final message.",
    "Compare the work against every requirement. Preserve completed work and do not repeat or overwrite it.",
    "If requirements remain, implement them now. Run relevant focused checks and continue working rather than returning another plan.",
    "If every requirement is genuinely complete, finish with this exact marker on its own final line: " + SUPERVISOR_COMPLETE_MARKER,
    "If progress is impossible without a human decision, finish with this exact marker on its own final line: " + SUPERVISOR_BLOCKED_MARKER + " and explain what is needed.",
    "Do not emit either marker while any requirement remains unfinished.",
    "This is automatic recovery attempt " + String(attempt) + " of " + String(maxAttempts) + ".",
  ].join("\n\n");
}
