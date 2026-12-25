/**
 * Sentinel request lifecycle (runtime side).
 *
 * One persistent Sentinel per worker (lib/sentinel-store.ts), serialized
 * evaluations per worker, bounded waits, cancellation, and a runtime-owned
 * waiting registry the liveness watchdog reads. Every failure path denies:
 * no decision, a malformed decision, a timeout, or a crash never yields an
 * authorization.
 */
import { randomUUID } from "node:crypto";
import { createSentinelAuthorization } from "./sandbox/sentinel-authorization.mjs";
import { getChildLauncherToken } from "./sandbox/launch.mjs";
import { buildSentinelBrief, SENTINEL_SYSTEM_PROMPT } from "./sentinel-prompt.ts";
import { recordSentinelDecision } from "./sentinel-store.ts";
import { runSentinelDecisionTurn } from "./sentinel-run.ts";
import type { SentinelSessionLike } from "./sentinel-run.ts";

export type SentinelApproval =
  | { kind: "approved"; authorization: Record<string, unknown>; requestId: string }
  | { kind: "denied"; reason: string; requestId: string }
  | { kind: "unavailable"; reason: string; requestId: string };

export interface SentinelRequestInput {
  workerSessionId: string;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  analysisReason: string;
  analysisComplete: boolean;
  features: string[];
  taskContext?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

type Provider = (workerSessionId: string) => Promise<SentinelSessionLike>;
let provider: Provider | null = null;
export function registerSentinelProvider(fn: Provider): void { provider = fn; }
export function __setSentinelProviderForTests(fn: Provider | null): void { provider = fn; }

const WAITING_KEY = "__piWebSentinelWaiting";
function waitingMap(): Map<string, { requestId: string; since: number }> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[WAITING_KEY] instanceof Map)) g[WAITING_KEY] = new Map();
  return g[WAITING_KEY] as Map<string, { requestId: string; since: number }>;
}
export function isWorkerWaitingForSentinel(workerSessionId: string): boolean { return waitingMap().has(workerSessionId); }
export function getSentinelWait(workerSessionId: string) { return waitingMap().get(workerSessionId); }

const QUEUES_KEY = "__piWebSentinelQueues";
function queues(): Map<string, Promise<unknown>> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[QUEUES_KEY] instanceof Map)) g[QUEUES_KEY] = new Map();
  return g[QUEUES_KEY] as Map<string, Promise<unknown>>;
}

async function evaluate(input: SentinelRequestInput, requestId: string): Promise<SentinelApproval> {
  const timeoutMs = input.timeoutMs ?? Number(process.env.PI_WEB_SENTINEL_TIMEOUT_MS || 120_000);
  if (!provider) return { kind: "unavailable", reason: "sentinel-unavailable", requestId };
  if (input.signal?.aborted) return { kind: "denied", reason: "cancelled", requestId };
  waitingMap().set(input.workerSessionId, { requestId, since: Date.now() });
  try {
    const session = await provider(input.workerSessionId);
    if (input.signal?.aborted) return { kind: "denied", reason: "cancelled", requestId };
    const outcome = await runSentinelDecisionTurn(session, SENTINEL_SYSTEM_PROMPT + "\n\n" + buildSentinelBrief({
      requestId, workerSessionId: input.workerSessionId, command: input.command, cwd: input.cwd,
      analysisReason: input.analysisReason, analysisComplete: input.analysisComplete,
      features: input.features, taskContext: input.taskContext,
    }), { timeoutMs, signal: input.signal });
    if (outcome.kind === "cancelled") return { kind: "denied", reason: "cancelled", requestId };
    if (outcome.kind === "timeout") { try { recordSentinelDecision(input.workerSessionId, "error", "sentinel-timeout"); } catch {} return { kind: "denied", reason: "sentinel-timeout", requestId }; }

    if (outcome.kind === "invalid") { try { recordSentinelDecision(input.workerSessionId, "error", "sentinel-invalid-response:" + outcome.reason); } catch {} return { kind: "denied", reason: "sentinel-invalid-response:" + outcome.reason, requestId }; }
    if (outcome.decision.decision === "deny") { try { recordSentinelDecision(input.workerSessionId, "deny", outcome.decision.reason); } catch {} return { kind: "denied", reason: outcome.decision.reason, requestId }; }
    const key = getChildLauncherToken();
    if (!key) return { kind: "unavailable", reason: "launcher-token-unavailable", requestId };
    const authorization = createSentinelAuthorization({
      key, requestId, sessionId: input.workerSessionId, command: input.command, cwd: input.cwd,
      env: input.env ?? {}, ttlMs: Math.min(60_000, Math.max(1_000, timeoutMs)),
    });
    try { recordSentinelDecision(input.workerSessionId, "approve", outcome.decision.reason); } catch {}
    return { kind: "approved", authorization: authorization as unknown as Record<string, unknown>, requestId };
  } catch (error) {
    return { kind: "unavailable", reason: "sentinel-error:" + (error instanceof Error ? error.message : String(error)), requestId };
  } finally {
    const current = waitingMap().get(input.workerSessionId);
    if (current?.requestId === requestId) waitingMap().delete(input.workerSessionId);
  }
}

export function requestSentinelApproval(input: SentinelRequestInput): Promise<SentinelApproval> {
  const requestId = randomUUID();
  const queue = queues();
  const previous = queue.get(input.workerSessionId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => evaluate(input, requestId));
  queue.set(input.workerSessionId, run);
  void run.finally(() => { if (queue.get(input.workerSessionId) === run) queue.delete(input.workerSessionId); });
  return run;
}
