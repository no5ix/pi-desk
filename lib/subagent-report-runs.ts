/**
 * Which sessions' next run exists because a subagent's report arrived.
 *
 * A background subagent's report is delivered into the parent as a custom message that
 * starts a turn (`triggerTurn` in `lib/subagent-runtime.ts`). The subagent's own session
 * announces nothing (its wrapper is suppressed), and the parent's woken run is the parent
 * *answering* the report — with every subagent settled it is the end of the job the reader
 * asked for, and the announcer announces it (`lib/rpc-manager.ts`, `notifyAgentRunComplete`).
 * The mark is what tells that run from one the reader sent: it is consumed by exactly one
 * run, at the announcement, and carries the whole job's span into the sentence (the runs
 * that ended silenced mid-job recorded the job's start).
 *
 * The table lives on `globalThis` because the Next dev server reloads modules while the
 * running sessions, and the marks, must outlive it (`lib/rpc-manager.ts`).
 */
declare global {
  var __piSubagentReportDrivenParents: Set<string> | undefined;
}

function getReportDrivenParents(): Set<string> {
  globalThis.__piSubagentReportDrivenParents ??= new Set();
  return globalThis.__piSubagentReportDrivenParents;
}

export function markSubagentReportRun(parentSessionId: string): void {
  getReportDrivenParents().add(parentSessionId);
}

/** True once for each marked run, and only for it. */
export function takeSubagentReportRun(parentSessionId: string): boolean {
  const parents = getReportDrivenParents();
  const marked = parents.has(parentSessionId);
  parents.delete(parentSessionId);
  return marked;
}

/** The marked parents, for the debug panel and tests. Nothing is created or consumed. */
export function peekSubagentReportRuns(): string[] {
  return [...getReportDrivenParents()];
}
