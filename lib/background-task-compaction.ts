/**
 * Decides whether an idle conversation should compact while its background work continues.
 *
 * This is deliberately a command-and-runtime heuristic, not an ETA predictor. The task manager
 * remains the source of task state; command classification only chooses how long a task must
 * actually run before it is considered long-running. Output volume is diagnostic evidence, not
 * a requirement: quiet builds and tests are still legitimate long tasks.
 */

export interface BackgroundTaskCompactionCandidate {
  command: string | null;
  name: string | null;
  startTime: number;
  bytesWritten: number;
}

export type BackgroundTaskDurationClass = "long" | "short" | "unknown";

export const LONG_TASK_MIN_RUNTIME_MS = 10_000;
export const UNKNOWN_TASK_MIN_RUNTIME_MS = 30_000;
export const BACKGROUND_TASK_COMPACTION_CONTEXT_PERCENT = 80;

const LONG_COMMAND = /\\b(?:xcodebuild|swift\\s+(?:build|test)|cargo\\s+(?:build|test|check)|go\\s+(?:build|test)|(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:build|test|check|typecheck|lint)|(?:npx|bunx)\\s+(?:tsc|vitest|jest|playwright|pytest)|pytest|vitest|jest|playwright|tsc|turbo\\s+(?:run\\s+)?(?:build|test)|make(?:\\s|$)|docker\\s+build|gradle|mvn(?:w)?\\s)/i;
const LONG_NAME = /\\b(?:build|building|compile|compiling|test|testing|tests|suite|install|installation|typecheck|type-check|xcodebuild)\\b/i;
const SHORT_COMMAND = /^\\s*(?:(?:git\\s+(?:status|diff|log|show|branch|rev-parse)|pwd|ls|find|rg|grep|cat|head|tail|sed|awk|echo|printf|which|stat|du|df|wc|true|false)(?:\\s|$))/i;

export function classifyBackgroundTaskDuration(
  task: Pick<BackgroundTaskCompactionCandidate, "command" | "name">,
): BackgroundTaskDurationClass {
  const command = task.command?.trim() ?? "";
  if (LONG_COMMAND.test(command) || LONG_NAME.test(task.name ?? "")) return "long";
  if (command && SHORT_COMMAND.test(command)) return "short";
  return "unknown";
}

export interface BackgroundTaskCompactionAssessment {
  shouldCompact: boolean;
  /** Delay until the next meaningful runtime threshold, or null when no recheck is useful. */
  recheckAfterMs: number | null;
  qualifyingTaskIds: string[];
}

export function assessBackgroundTaskCompaction(
  tasks: readonly (BackgroundTaskCompactionCandidate & { id: string })[],
  now: number,
  contextPercent: number | null,
): BackgroundTaskCompactionAssessment {
  if (contextPercent === null || !Number.isFinite(contextPercent)
    || contextPercent < BACKGROUND_TASK_COMPACTION_CONTEXT_PERCENT) {
    return { shouldCompact: false, recheckAfterMs: null, qualifyingTaskIds: [] };
  }

  let recheckAfterMs: number | null = null;
  const qualifyingTaskIds: string[] = [];
  for (const task of tasks) {
    const durationClass = classifyBackgroundTaskDuration(task);
    if (durationClass === "short") continue;
    const threshold = durationClass === "long"
      ? LONG_TASK_MIN_RUNTIME_MS
      : UNKNOWN_TASK_MIN_RUNTIME_MS;
    const elapsed = Number.isFinite(task.startTime) ? Math.max(0, now - task.startTime) : 0;
    if (elapsed >= threshold) {
      qualifyingTaskIds.push(task.id);
    } else {
      const remaining = threshold - elapsed;
      recheckAfterMs = recheckAfterMs === null ? remaining : Math.min(recheckAfterMs, remaining);
    }
  }
  return {
    shouldCompact: qualifyingTaskIds.length > 0,
    recheckAfterMs: qualifyingTaskIds.length > 0 ? null : recheckAfterMs,
    qualifyingTaskIds,
  };
}
