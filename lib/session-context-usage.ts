import { statSync } from "fs";
import { buildSessionProjection, calculateContextTokens, estimateTokens, getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { isRecord } from "./is-record";
import { parseContextWindow } from "./model-context";
import { getModelsConfigPath, readModelsConfig } from "./models-config-store";
import type { ContextUsage } from "./pi-types";
import type { AgentMessage, AgentUsage, SessionEntry } from "./types";

/**
 * The context reading of a conversation the runtime does **not** hold.
 *
 * The live reading is `AgentSession.getContextUsage()` in the runtime, so it exists only for
 * a session the runtime holds on a model whose limits its registry knows. A completed
 * conversation opened from the sidebar, a side chat, a subagent run, and every conversation
 * read after the runtime restarted had no reading at all, and the header's context chip -
 * the conversation's context info - showed nothing on them. The session file carries
 * everything pi's own calculation needs besides the window: the projected context, the
 * compaction entries, and each assistant turn's usage. The window is the one thing the file
 * does not carry, so it is resolved from pi's built-in catalog and the user's `models.json`.
 *
 * The rules are pi's, not invented (`AgentSession.getContextUsage`):
 * - the context size is the last trustworthy assistant usage (`usage.totalTokens`, else the
 *   four parts; an aborted turn, an errored turn and an all-zero usage are not trustworthy)
 *   plus an estimate of everything appended after it;
 * - after a compaction only an assistant that answered **after** the latest compaction can be
 *   trusted - an older usage measures a context that no longer exists - and while no such
 *   assistant has answered, the token count is unknown until the next response;
 * - no window, no percent. A percentage of an unknown denominator is a made-up number, so
 *   this answers `null` and the header falls back to the conversation's totals.
 */

/** pi's own rule: the provider's total when it reported one, else the sum of the parts. */
function contextTokensOf(usage: AgentUsage): number {
  return calculateContextTokens(usage as never);
}

/**
 * The context size an assistant turn measured, or 0 when the turn cannot be trusted. pi skips
 * aborted and errored turns and all-zero usage: neither measures the context that exists now.
 */
function trustedUsageTokens(message: AgentMessage | undefined): number {
  if (!message || message.role !== "assistant") return 0;
  if (message.stopReason === "aborted" || message.stopReason === "error") return 0;
  return message.usage ? contextTokensOf(message.usage) : 0;
}

/**
 * The tokens the last model call saw, plus everything appended after it, estimated the way pi
 * estimates (`estimateTokens` over each later message). With no trustworthy usage at all - a
 * transcript whose every turn was aborted - the whole context is estimated.
 */
export function estimateContextMessagesTokens(messages: AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const usageTokens = trustedUsageTokens(messages[i]);
    if (usageTokens <= 0) continue;
    let trailing = 0;
    for (let j = i + 1; j < messages.length; j++) trailing += estimateTokens(messages[j] as never);
    return usageTokens + trailing;
  }
  let estimated = 0;
  for (const message of messages) estimated += estimateTokens(message as never);
  return estimated;
}

interface Projection {
  entries: { sourceEntry: SessionEntry; messages: AgentMessage[] }[];
  messages: AgentMessage[];
  model: { provider: string; modelId: string } | null;
}

/**
 * The leaf the projection is built from. pi's projection answers with an empty context for a
 * `null` leaf, so a caller that only has the entries falls back to the file's last entry - the
 * branch the sidebar opened, which is what the conversation shows.
 */
function leafOf(branchEntries: SessionEntry[], leafId?: string | null): string | null {
  if (leafId) return leafId;
  const last = branchEntries[branchEntries.length - 1];
  return typeof last?.id === "string" ? last.id : null;
}

/** The projection's own reading, for a caller that has already projected the entries. */
export function estimateSessionContextUsageFromProjection(
  projection: Projection,
  branchEntries: SessionEntry[],
  contextWindow: number,
): ContextUsage | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const latestCompaction = getLatestCompactionEntry(branchEntries as never);
  if (latestCompaction) {
    // Only an assistant that answered after the latest compaction measures the context that
    // exists now. `sourceEntry.id` is how a projected message is traced back to its entry.
    const trustedEntryIds = new Set<string>();
    for (const entry of projection.entries) {
      if (entry.messages.some((message) => trustedUsageTokens(message) > 0)) {
        trustedEntryIds.add(entry.sourceEntry.id);
      }
    }
    const cut = branchEntries.findIndex((entry) => entry.id === (latestCompaction as { id: string }).id);
    const hasPostCompactionUsage = cut >= 0
      && branchEntries.slice(cut + 1).some((entry) => trustedEntryIds.has(entry.id));
    if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
  }
  const tokens = estimateContextMessagesTokens(projection.messages);
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
}

/**
 * The conversation's context reading over its branch, with the window the caller resolved.
 * `null` says the percentage cannot be known (no window); a reading with `tokens: null` says
 * the window is known and the size is not yet measurable - right after a compaction, which is
 * exactly the state pi reports as unknown until the next response.
 */
export function estimateSessionContextUsage(
  branchEntries: SessionEntry[],
  contextWindow: number,
  leafId?: string | null,
): ContextUsage | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return estimateSessionContextUsageFromProjection(
    buildSessionProjection(branchEntries as never, leafOf(branchEntries, leafId)) as unknown as Projection,
    branchEntries,
    contextWindow,
  );
}

/**
 * The model this conversation answers on: the branch's last recorded model, else the model of
 * its last assistant reply (a session that started on a default records no `model_change`).
 */
export function sessionModelFromEntries(branchEntries: SessionEntry[]): { provider: string; modelId: string } | null {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry.type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider : "";
      const modelId = typeof entry.modelId === "string" ? entry.modelId : "";
      if (provider && modelId) return { provider, modelId };
    }
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const message = entry.message;
      const provider = typeof message.provider === "string" ? message.provider : "";
      const modelId = typeof message.model === "string" ? message.model : "";
      if (provider && modelId) return { provider, modelId };
    }
  }
  return null;
}

/** `models.json` read once per change: the session read runs on every conversation open. */
let modelsConfigCache: { path: string; mtimeMs: number; config: Record<string, unknown> } | null = null;

function readModelsConfigCached(): Record<string, unknown> {
  try {
    const path = getModelsConfigPath();
    const mtimeMs = statSync(path).mtimeMs;
    if (modelsConfigCache && modelsConfigCache.path === path && modelsConfigCache.mtimeMs === mtimeMs) {
      return modelsConfigCache.config;
    }
    const config = readModelsConfig(path);
    modelsConfigCache = { path, mtimeMs, config };
    return config;
  } catch {
    // models.json missing, unreadable, or a dangling link: the built-in catalog decides.
    modelsConfigCache = null;
    return { providers: {} };
  }
}

/**
 * The window the user's own `models.json` states: a `modelOverrides` entry first (Settings ›
 * Models writes it, and pi applies it over the catalog for built-in providers as well), then
 * the custom provider's model entry.
 */
function modelsConfigContextWindow(config: Record<string, unknown>, provider: string, modelId: string): number {
  const providers = isRecord(config.providers) ? config.providers : undefined;
  const providerConfig = providers && isRecord(providers[provider]) ? providers[provider] : undefined;
  if (!providerConfig) return 0;
  const overrides = isRecord(providerConfig.modelOverrides) ? providerConfig.modelOverrides : undefined;
  const override = overrides && isRecord(overrides[modelId]) ? overrides[modelId] : undefined;
  const fromOverride = override ? parseContextWindow(override.contextWindow) : undefined;
  if (fromOverride) return fromOverride;
  if (Array.isArray(providerConfig.models)) {
    for (const entry of providerConfig.models) {
      if (!isRecord(entry) || entry.id !== modelId) continue;
      const parsed = parseContextWindow(entry.contextWindow);
      if (parsed) return parsed;
    }
  }
  return 0;
}

/**
 * The context window of `provider/modelId`: the user's `models.json` (its override, then its
 * custom provider entry), then pi's built-in catalog. 0 when nobody states one, which is the
 * honest answer and keeps the header from inventing a percentage.
 */
export function resolveContextWindow(
  provider: string,
  modelId: string,
  modelsConfig: Record<string, unknown> = readModelsConfigCached(),
): number {
  if (!provider || !modelId) return 0;
  const declared = modelsConfigContextWindow(modelsConfig, provider, modelId);
  if (declared > 0) return declared;
  // pi's own catalog lookup, so a built-in model answers with the window pi maintains for it.
  const builtin = getBuiltinModel(provider as never, modelId as never) as { contextWindow?: number } | undefined;
  return typeof builtin?.contextWindow === "number" && builtin.contextWindow > 0 ? builtin.contextWindow : 0;
}

/**
 * One read of a session's entries, and it never throws: a session read must answer with the
 * context reading when it can and with nothing when it cannot, never with a failed page.
 */
export function readSessionContextUsage(
  branchEntries: SessionEntry[],
  leafId: string | null,
  modelsConfig?: Record<string, unknown>,
): ContextUsage | null {
  try {
    if (branchEntries.length === 0) return null;
    // One projection: pi's own context settings resolution names the model the conversation
    // answers on, and the session's last recorded model is the fallback for a session that
    // started on a default and never wrote a `model_change`.
    const projection = buildSessionProjection(branchEntries as never, leafOf(branchEntries, leafId)) as unknown as Projection;
    const model = projection.model ?? sessionModelFromEntries(branchEntries);
    const contextWindow = model ? resolveContextWindow(model.provider, model.modelId, modelsConfig) : 0;
    return estimateSessionContextUsageFromProjection(projection, branchEntries, contextWindow);
  } catch {
    return null;
  }
}
