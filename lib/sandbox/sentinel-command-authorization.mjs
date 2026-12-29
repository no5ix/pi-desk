import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";

/**
 * Shared approval transport and verdict validation for every Sentinel-gated
 * execution boundary, including commands and structured file mutations.
 */
export async function requestSentinelAuthorization(options) {
  const {
    requestSentinelApproval,
    request,
    signal,
    requireApprovalWhenMissing = false,
    missingMessage = "Sentinel approval is unavailable; execution was refused",
    deniedMessage = "Sentinel denied this operation; nothing was executed.",
  } = options;
  if (signal?.aborted) return { approval: undefined, cancelled: true };
  if (typeof requestSentinelApproval !== "function") {
    if (requireApprovalWhenMissing) throw new Error(missingMessage);
    return { approval: undefined, cancelled: false };
  }
  const verdict = await requestSentinelApproval({ ...request, signal });
  if (signal?.aborted) return { approval: undefined, cancelled: true };
  if (verdict?.decision !== "approve" || typeof verdict.requestId !== "string" || verdict.requestId.length === 0) {
    throw new Error(verdict?.reason || deniedMessage);
  }
  return { approval: verdict, cancelled: false };
}

/**
 * Shared command-review boundary for host and session execution adapters.
 * Callers decide what to do after approval (host launch, Seatbelt launch, etc.);
 * this helper owns analysis, cancellation, and fail-closed verdict rules.
 */
export async function authorizeSentinelCommand(options) {
  const {
    command,
    analysisCommand = command,
    cwd,
    env,
    signal,
    workspaceRoots,
    executionBoundary,
    ...authorizationOptions
  } = options;
  const analysis = analyzeBashCommand({
    command: analysisCommand,
    cwd,
    workspaceRoots: Array.isArray(workspaceRoots) ? workspaceRoots : [cwd],
  });
  if (!analysis.requiresSentinel) {
    return { analysis, approval: undefined, cancelled: Boolean(signal?.aborted) };
  }
  const authorization = await requestSentinelAuthorization({
    ...authorizationOptions,
    signal,
    request: {
      command,
      cwd,
      env,
      analysis,
      ...(executionBoundary ? { executionBoundary } : {}),
    },
  });
  return { analysis, ...authorization };
}
