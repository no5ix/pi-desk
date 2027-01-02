/** Shared, transport-independent idle decision policy for gateway-managed Next.js. */
export const DEFAULT_SERVER_IDLE_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_SERVER_ACTIVITY_TIMEOUT_MS = 30 * 60_000;
export const SERVER_RUN_DEFERRAL_MS = 60_000;
export const SERVER_RUN_DEFERRAL_MAX_MS = 30 * 60_000;

/**
 * @param {{now:number,owned:boolean,attached?:boolean,activeRequests:number,lastActivityAt:number,
 * idleTimeoutMs:number,activityTimeoutMs:number,runtimeBusy:boolean,runDeferredSince:number|null,
 * runDeferralMs?:number,runDeferralMaxMs?:number}} input
 * @returns {{action:"none"|"stop",state:"idle"|"active"|"armed"|"waiting-for-run"|"not-owned"|"disabled",
 * deadline:number|null,runDeferredSince:number|null}}
 */
export function evaluateServerIdlePolicy(input) {
  const deferredAt = input.runDeferredSince ?? null;
  if (!input.owned) return { action: "none", state: input.attached ? "not-owned" : "idle", deadline: null, runDeferredSince: deferredAt };
  if (input.idleTimeoutMs === 0 && input.activityTimeoutMs === 0) {
    return { action: "none", state: "disabled", deadline: null, runDeferredSince: deferredAt };
  }
  const grace = input.idleTimeoutMs > 0 && input.activeRequests === 0 ? input.lastActivityAt + input.idleTimeoutMs : null;
  const ceiling = input.activityTimeoutMs > 0 ? input.lastActivityAt + input.activityTimeoutMs : null;
  const deadline = grace !== null && ceiling !== null ? Math.min(grace, ceiling) : grace ?? ceiling;
  if (deadline === null) return { action: "none", state: "active", deadline: null, runDeferredSince: deferredAt };
  if (input.now < deadline) return { action: "none", state: "armed", deadline, runDeferredSince: deferredAt };
  const deferralMs = input.runDeferralMs ?? SERVER_RUN_DEFERRAL_MS;
  const deferralMaxMs = input.runDeferralMaxMs ?? SERVER_RUN_DEFERRAL_MAX_MS;
  if (input.runtimeBusy && (deferredAt === null || input.now - deferredAt < deferralMaxMs)) {
    return { action: "none", state: "waiting-for-run", deadline: input.now + deferralMs, runDeferredSince: deferredAt ?? input.now };
  }
  return { action: "stop", state: "idle", deadline: null, runDeferredSince: deferredAt };
}
