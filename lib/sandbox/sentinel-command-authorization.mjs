import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";

/**
 * Shared command-review boundary for host and session execution adapters.
 * Callers decide what to do after approval (host launch, Seatbelt launch, etc.);
 * this helper owns the common analysis, cancellation, and fail-closed verdict rules.
 */
export async function authorizeSentinelCommand(options) {
  const {
    command,
    analysisCommand = command,
    cwd,
    env,
    signal,
    workspaceRoots,
    requestSentinelApproval,
    executionBoundary,
    requireApprovalWhenMissing = false,
  } = options;
  const analysis = analyzeBashCommand({
    command: analysisCommand,
    cwd,
    workspaceRoots: Array.isArray(workspaceRoots) ? workspaceRoots : [cwd],
  });
  if (!analysis.requiresSentinel) return { analysis, approval: undefined, cancelled: Boolean(signal?.aborted) };
  if (typeof requestSentinelApproval !== "function") {
    if (requireApprovalWhenMissing) {
      throw new Error("Sentinel approval is unavailable; execution was refused");
    }
    return { analysis, approval: undefined, cancelled: Boolean(signal?.aborted) };
  }
  const verdict = await requestSentinelApproval({
    command,
    cwd,
    env,
    analysis,
    signal,
    ...(executionBoundary ? { executionBoundary } : {}),
  });
  if (signal?.aborted) return { analysis, approval: undefined, cancelled: true };
  if (verdict?.decision !== "approve" || typeof verdict.requestId !== "string" || verdict.requestId.length === 0) {
    throw new Error(verdict?.reason || "Sentinel denied this operation; nothing was executed.");
  }
  return { analysis, approval: verdict, cancelled: false };
}
