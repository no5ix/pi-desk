import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  extractSystemPromptFromEntries,
  readEffectiveSystemPromptSnapshot,
  readEffectiveSystemPromptSnapshotForBranch,
} from "./effective-system-prompt.ts";
import type { SessionEntry } from "./types";
import { isThinkingLevel } from "./thinking-levels.ts";

interface LiveWorkerLike {
  getExactSystemPromptOverride(): string | undefined;
  inner: {
    routedModel?: {
      model?: { provider: string; id: string };
      thinkingLevel?: string;
    };
    model?: { provider: string; id: string };
    agent: {
      state?: {
        systemPrompt?: string;
        thinkingLevel?: string;
      };
    };
    systemPrompt?: string;
  };
}

export interface EvaluatorWorkerInheritance {
  systemPrompt?: string;
  model: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingLevel;
}

/**
 * Resolve the worker facts an evaluator must inherit without depending on a live wrapper.
 * A live wrapper supplies the most recent in-memory state; released workers are reconstructed
 * from the durable prompt snapshot and the active branch's persisted model/thinking events.
 */
export function resolveEvaluatorWorkerInheritance(args: {
  workerSessionId: string;
  workerBranch: readonly SessionEntry[];
  worker?: LiveWorkerLike;
}): EvaluatorWorkerInheritance {
  const { workerSessionId, workerBranch, worker } = args;
  const branchProviderPrompt = readEffectiveSystemPromptSnapshotForBranch(workerSessionId, workerBranch)?.systemPrompt;
  const storedWorkerPrompt = readEffectiveSystemPromptSnapshot(workerSessionId);
  const transcriptPrompt = extractSystemPromptFromEntries(workerBranch);
  const systemPrompt = worker
    ? worker.getExactSystemPromptOverride()
      // Prefer a provider capture anchored in this exact branch. The session-wide latest
      // pointer may belong to a different branch after a branch switch or historical fork.
      ?? branchProviderPrompt
      ?? worker.inner.agent.state?.systemPrompt
      ?? worker.inner.systemPrompt
      ?? transcriptPrompt
      ?? storedWorkerPrompt
      ?? undefined
    : branchProviderPrompt ?? transcriptPrompt ?? storedWorkerPrompt ?? undefined;

  const liveWorkerModel = worker?.inner.routedModel?.model ?? worker?.inner.model;
  const latestPersistedModelEntry = workerBranch.findLast((entry) => {
    if (entry.type === "model_change") return true;
    if (entry.type !== "message" || entry.message.role !== "assistant") return false;
    const message = entry.message as { provider?: unknown; model?: unknown };
    return typeof message.provider === "string" && typeof message.model === "string";
  });
  const persistedWorkerModel = latestPersistedModelEntry?.type === "model_change"
    ? { provider: latestPersistedModelEntry.provider, modelId: latestPersistedModelEntry.modelId }
    : latestPersistedModelEntry?.type === "message"
      ? {
          provider: (latestPersistedModelEntry.message as { provider: string }).provider,
          modelId: (latestPersistedModelEntry.message as { model: string }).model,
        }
      : null;
  const model = liveWorkerModel
    ? { provider: liveWorkerModel.provider, modelId: liveWorkerModel.id }
    : persistedWorkerModel;

  const storedWorkerThinkingLevel = workerBranch.findLast((entry) => entry.type === "thinking_level_change");
  const liveRoutedThinkingLevel = worker?.inner.routedModel?.thinkingLevel;
  const liveAgentThinkingLevel = worker?.inner.agent.state?.thinkingLevel;
  const thinkingLevel = (isThinkingLevel(liveRoutedThinkingLevel) ? liveRoutedThinkingLevel : undefined)
    ?? (isThinkingLevel(liveAgentThinkingLevel) ? liveAgentThinkingLevel : undefined)
    ?? (storedWorkerThinkingLevel?.type === "thinking_level_change"
      ? storedWorkerThinkingLevel.thinkingLevel as ThinkingLevel
      : undefined);

  return { systemPrompt, model, thinkingLevel };
}
