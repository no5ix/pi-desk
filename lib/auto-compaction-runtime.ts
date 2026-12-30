export type AutoCompactionEligibilityReason =
  | "session_not_alive"
  | "compaction_in_progress"
  | "disabled"
  | "context_usage_unavailable"
  | "below_threshold"
  | "no_task_patterns"
  | "model_generating"
  | "transcript_anchor_missing"
  | "retry_backoff"
  | "task_already_compacted"
  | "no_matching_task"
  | "eligible_foreground"
  | "eligible_background";

export interface AutoCompactionEligibilityInput {
  alive: boolean;
  compacting: boolean;
  enabled: boolean;
  contextPercent: number | null;
  contextThreshold: number;
  hasTaskPatterns: boolean;
  matchingForegroundTasks: number;
  activeMatchingForegroundTasks: number;
  unanchoredForegroundTasks: number;
  retryBackoffTasks: number;
  alreadyCompactedTasks: number;
  matchingBackgroundTasks: number;
  isStreaming: boolean;
  hasStreamingMessage: boolean;
}

export type AutoCompactionEligibility =
  | { eligible: true; reason: "eligible_foreground" | "eligible_background" }
  | { eligible: false; reason: Exclude<AutoCompactionEligibilityReason, "eligible_foreground" | "eligible_background"> };

/**
 * Pure gate for task-aware compaction. Keep the order intentional: a high context
 * percentage alone never authorizes compaction, and background tasks never authorize
 * it while the agent is generating a model response.
 */
export function evaluateAutoCompactionEligibility(
  input: AutoCompactionEligibilityInput,
): AutoCompactionEligibility {
  if (!input.alive) return { eligible: false, reason: "session_not_alive" };
  if (input.compacting) return { eligible: false, reason: "compaction_in_progress" };
  if (!input.enabled) return { eligible: false, reason: "disabled" };
  if (input.contextPercent === null || !Number.isFinite(input.contextPercent)) {
    return { eligible: false, reason: "context_usage_unavailable" };
  }
  if (input.contextPercent < input.contextThreshold) return { eligible: false, reason: "below_threshold" };
  if (!input.hasTaskPatterns) return { eligible: false, reason: "no_task_patterns" };
  if (input.isStreaming && (input.hasStreamingMessage || input.activeMatchingForegroundTasks === 0)) {
    return { eligible: false, reason: "model_generating" };
  }
  // An unanchored active foreground command can sit before the chosen boundary.
  // Fail closed even if another task would otherwise authorize compaction.
  if (input.unanchoredForegroundTasks > 0) return { eligible: false, reason: "transcript_anchor_missing" };
  if (input.matchingForegroundTasks > 0) return { eligible: true, reason: "eligible_foreground" };
  if (input.matchingBackgroundTasks > 0) return { eligible: true, reason: "eligible_background" };
  if (input.retryBackoffTasks > 0) return { eligible: false, reason: "retry_backoff" };
  if (input.alreadyCompactedTasks > 0) return { eligible: false, reason: "task_already_compacted" };
  return { eligible: false, reason: "no_matching_task" };
}

export function findEarliestForegroundCompactionAnchorIndex(
  entries: readonly { sourceEntry: { type: string; message?: { role?: string; content?: unknown } } }[],
  toolCallIds: ReadonlySet<string>,
): number {
  if (toolCallIds.size === 0) return -1;
  return entries.findIndex((entry) => {
    const source = entry.sourceEntry;
    if (source.type !== "message" || source.message?.role !== "assistant" || !Array.isArray(source.message.content)) {
      return false;
    }
    return source.message.content.some((block) => {
      if (!block || typeof block !== "object") return false;
      const toolCall = block as { type?: unknown; id?: unknown };
      return toolCall.type === "toolCall" && typeof toolCall.id === "string" && toolCallIds.has(toolCall.id);
    });
  });
}

export type AutoCompactionContinuationReason =
  | "session_destroyed"
  | "model_generation_resumed"
  | "foreground_task_finished"
  | "background_registry_unavailable"
  | "background_snapshot_incomplete"
  | "background_task_finished"
  | "task_still_running";

export type AutoCompactionContinuation =
  | { ok: true; reason: "task_still_running" }
  | { ok: false; reason: Exclude<AutoCompactionContinuationReason, "task_still_running"> };

/**
 * Revalidate the exact task IDs that authorized the summarization. A newly-started
 * task with the same command pattern must not keep an obsolete summary alive.
 */
export function validateAutoCompactionContinuation(input: {
  alive: boolean;
  isStreaming: boolean;
  hasStreamingMessage: boolean;
  selectedForegroundTaskIds: readonly string[];
  activeForegroundTaskIds: ReadonlySet<string>;
  selectedBackgroundTaskIds: readonly string[];
  backgroundRegistryReady: boolean;
  backgroundSnapshotComplete: boolean;
  activeBackgroundTaskIds: ReadonlySet<string>;
}): AutoCompactionContinuation {
  if (!input.alive) return { ok: false, reason: "session_destroyed" };
  const foregroundStillRunning = input.selectedForegroundTaskIds.some((id) =>
    input.activeForegroundTaskIds.has(id),
  );
  if (input.isStreaming && (input.hasStreamingMessage || !foregroundStillRunning)) {
    return { ok: false, reason: "model_generation_resumed" };
  }
  if (foregroundStillRunning) return { ok: true, reason: "task_still_running" };
  if (input.selectedForegroundTaskIds.length > 0) {
    // Do not silently substitute a different matching task.
    return { ok: false, reason: "foreground_task_finished" };
  }
  if (!input.backgroundRegistryReady) {
    return { ok: false, reason: "background_registry_unavailable" };
  }
  if (!input.backgroundSnapshotComplete) {
    return { ok: false, reason: "background_snapshot_incomplete" };
  }
  if (input.selectedBackgroundTaskIds.some((id) => input.activeBackgroundTaskIds.has(id))) {
    return { ok: true, reason: "task_still_running" };
  }
  return { ok: false, reason: "background_task_finished" };
}
