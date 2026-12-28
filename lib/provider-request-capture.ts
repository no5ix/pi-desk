import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { writeEffectiveSystemPromptSnapshot } from "./effective-system-prompt.ts";

export type ProviderRequestSessionRole =
  | "branch"
  | "side-chat"
  | "evaluator"
  | "sentinel"
  | "subagent"
  | "chat-only";

export interface ProviderRequestCaptureMetadata {
  sessionId: string;
  role: ProviderRequestSessionRole;
  modelRuntime?: object;
  cwd?: string;
  /** Current persisted branch leaf, used to bind provider snapshots to their history point. */
  getBranchAnchorId?: () => string | null | undefined;
  captureState?: { requestIndex: number; payloadIndex: number; currentModel?: ProviderRequestModel };
  /** Avoid synchronous snapshot-file validation on every request when the prompt is unchanged. */
  lastSnapshotSha256?: string;
  lastSnapshotBranchAnchorId?: string;
}

interface ProviderRequestModel {
  id: string;
  provider: string;
  api: string;
  name?: string;
}

interface ProviderRequestContext {
  messages: readonly unknown[];
}

export interface ProviderRequestCaptureRecord {
  version: 1;
  sessionId: string;
  role: ProviderRequestSessionRole;
  runtimeId: string | null;
  requestIndex: number;
  stage: "agent-input" | "provider-payload";
  payloadIndex?: number;
  capturedAt: number;
  provider: string;
  modelId: string;
  api: string;
  systemPrompt: string;
  systemPromptSha256: string;
  messagesSha256: string;
  toolNames: string[];
  messages: unknown[];
  providerPayload?: unknown;
  providerPayloadSha256?: string;
}

type CapturableAgent = { streamFunction: StreamFn };

const INSTALLATION_MARK = Symbol.for("pi-desk.provider-request-capture-installed");
const METADATA_MARK = Symbol.for("pi-desk.provider-request-capture-metadata");
const runtimeIds = new WeakMap<object, string>();

/**
 * One-shot auxiliary completions (the automatic session title) reuse the session agent's
 * stream function for transport and auth plumbing, so their requests reach this capture
 * like the agent loop's. They are not the session's provider requests: their prompts must
 * never be recorded, and above all never persisted into the effective-prompt store that
 * Side Chat pinning and Evaluator inheritance read as "the prompt this session shows its
 * provider". Modules declare their prompts here; capture then recognises them at every stage.
 */
const auxiliarySystemPrompts = new Set<string>();

/** Declare a one-shot completion's system prompt as auxiliary: capture skips it at every stage. */
export function registerAuxiliarySystemPrompt(systemPrompt: string): void {
  if (systemPrompt.trim()) auxiliarySystemPrompts.add(systemPrompt);
}

export function isAuxiliarySystemPrompt(systemPrompt: string): boolean {
  return auxiliarySystemPrompts.has(systemPrompt);
}

/** Capture is opt-in because prompts and conversation history can contain private user data. */
export function isProviderRequestCaptureEnabled(): boolean {
  return process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS === "1";
}

function captureDirectory(): string {
  return process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR
    ? join(process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR)
    : join(getAgentDir(), "pi-desk", "provider-request-captures");
}

export function getProviderRequestCapturePath(sessionId: string, directory = captureDirectory()): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(directory, key + ".jsonl");
}

function runtimeId(runtime: object | undefined): string | null {
  if (!runtime) return null;
  let id = runtimeIds.get(runtime);
  if (!id) {
    id = randomUUID();
    runtimeIds.set(runtime, id);
  }
  return id;
}

function sanitizeCaptureValue(value: unknown, seen = new WeakSet<object>(), parentKey = ""): unknown {
  if (typeof value === "string") {
    if (/data:image\/[^,]*,/i.test(value)) return `[IMAGE_DATA_OMITTED length=${value.length}]`;
    return value
      .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, "$1 [REDACTED]")
      .replace(/([?&](?:api[_-]?(?:key|token)|access[_-]?token|refresh[_-]?token|security[_-]?token|token|secret|password)=)[^&#\s]*/gi, "$1[REDACTED]")
      // Prompts and user messages often contain copied .env/config lines rather than
      // structured credential fields. Redact those inline assignments as well.
      .replace(/\b([\w.-]*(?:api[_-]?(?:key|token)|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|token)\s*[:=]\s*)["']?[^,\s"'\x60]+["']?/gi, "$1[REDACTED]");
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const sanitized = value.map((item) => sanitizeCaptureValue(item, seen, parentKey));
    seen.delete(value);
    return sanitized;
  }

  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const hasImageMimeType = Object.entries(source).some(([key, item]) =>
    /^(?:mime.?type|content.?type)$/i.test(key) && typeof item === "string" && /^image\//i.test(item),
  );
  const isImage = source.type === "image"
    || /^(?:inline.?data|input.?image|image(?:.?url)?)$/i.test(parentKey)
    || /^(?:inline.?data|input.?image|image(?:.?url)?)$/i.test(String(source.type ?? ""))
    || hasImageMimeType;
  const isCredentialKey = (key: string) =>
    /(?:api.?key|api.?token|authorization|auth.?token|access.?token|refresh.?token|security.?token|access.?key|secret.?access.?key|id.?token|session.?token|client.?secret|private.?key|password|secret|cookie|credential|bearer|signature|token)/i.test(key)
    || /^token$/i.test(key);
  for (const [key, item] of Object.entries(source)) {
    if (isCredentialKey(key)) {
      result[key] = "[REDACTED]";
    } else if (isImage && key === "data") {
      result.data = { omitted: true, originalLength: typeof item === "string" ? item.length : null };
    } else {
      result[key] = sanitizeCaptureValue(item, seen, key);
    }
  }
  seen.delete(value);
  return result;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Persist only when the effective prompt changes; successful writes remain durable across restarts. */
function persistEffectivePromptSnapshot(metadata: ProviderRequestCaptureMetadata, prompt: string): void {
  if (!metadata.cwd || (metadata.role !== "branch" && metadata.role !== "side-chat") || !prompt.trim()) return;
  const promptHash = sha256(prompt);
  let branchAnchorId: string | undefined;
  try {
    branchAnchorId = metadata.getBranchAnchorId?.() ?? undefined;
  } catch {
    // Snapshot persistence is best-effort; a missing anchor must not affect the provider request.
  }
  if (metadata.lastSnapshotSha256 === promptHash
    && metadata.lastSnapshotBranchAnchorId === branchAnchorId) return;
  if (writeEffectiveSystemPromptSnapshot(metadata.sessionId, prompt, metadata.cwd, { branchAnchorId })) {
    metadata.lastSnapshotSha256 = promptHash;
    metadata.lastSnapshotBranchAnchorId = branchAnchorId;
  }
}

function captureState(metadata: ProviderRequestCaptureMetadata): { requestIndex: number; payloadIndex: number; currentModel?: ProviderRequestModel } {
  metadata.captureState ??= { requestIndex: 0, payloadIndex: 0 };
  return metadata.captureState;
}

function payloadRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function payloadMessages(payload: Record<string, unknown>): unknown[] {
  for (const key of ["messages", "input", "contents"]) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[];
  }
  return [];
}

function payloadText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    }).join("");
  }
  if (typeof content === "object" && content !== null && typeof (content as { text?: unknown }).text === "string") {
    return (content as { text: string }).text;
  }
  return "";
}

function payloadSystemPrompt(payload: Record<string, unknown>, fallback: string): string {
  const messages = payloadMessages(payload);
  // Explicit provider fields are the serialized system instruction. Prefer them over
  // the Pi transcript because before_agent_start may replace the provider prompt while
  // the transcript intentionally retains its original structured sections.
  for (const key of ["system", "instructions", "system_instruction", "systemInstruction"]) {
    if (typeof payload[key] === "string") return payload[key] as string;
    const value = payload[key];
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      // Some adapters serialize system prompts as arrays of text blocks; others use { parts }.
      const text = payloadText(record.content ?? record.parts ?? value);
      if (text) return text;
    }
  }
  const instructionMessages = messages.filter((message) => {
    if (typeof message !== "object" || message === null) return false;
    const role = (message as Record<string, unknown>).role;
    return role === "system" || role === "developer";
  }) as Array<Record<string, unknown>>;
  if (instructionMessages.length > 0) {
    let structuredSystemPrompt: string | undefined;
    if (instructionMessages.some((message) => message.role === "system" && message.sections !== undefined)) {
      try {
        const prompt = getCurrentSystemPrompt(messages as never);
        if (prompt.trim()) structuredSystemPrompt = prompt;
      } catch {
        // Fall back to serialized message content if the payload is not a Pi transcript.
      }
    }
    const instructions: string[] = [];
    let usedStructuredSystemPrompt = false;
    for (const message of instructionMessages) {
      if (message.role === "system" && message.sections !== undefined && structuredSystemPrompt) {
        if (!usedStructuredSystemPrompt) instructions.push(structuredSystemPrompt);
        usedStructuredSystemPrompt = true;
        continue;
      }
      const text = payloadText(message.content);
      if (text) instructions.push(text);
    }
    if (instructions.length > 0) return instructions.join("\n\n");
  }
  return fallback;
}

function isAuxiliaryRequestContext(context: ProviderRequestContext): boolean {
  if (auxiliarySystemPrompts.size === 0) return false;
  try {
    return isAuxiliarySystemPrompt(getCurrentSystemPrompt(context.messages as never));
  } catch {
    // Capture stays out of the request path; a context it cannot read is not an auxiliary one.
    return false;
  }
}

function isAuxiliaryProviderPayload(payload: unknown, getSystemPrompt: () => string): boolean {
  if (auxiliarySystemPrompts.size === 0) return false;
  try {
    return isAuxiliarySystemPrompt(payloadSystemPrompt(payloadRecord(payload), getSystemPrompt()));
  } catch {
    return false;
  }
}

function payloadToolNames(payload: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const key of ["tools", "functions"]) {
    const candidates = payload[key];
    if (!Array.isArray(candidates)) continue;
    for (const candidate of candidates) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const record = candidate as Record<string, unknown>;
      const nested = typeof record.function === "object" && record.function !== null
        ? record.function as Record<string, unknown>
        : null;
      const name = typeof record.name === "string" ? record.name : nested?.name;
      if (typeof name === "string" && name) names.add(name);
      if (Array.isArray(record.functionDeclarations)) {
        for (const declaration of record.functionDeclarations) {
          if (typeof declaration === "object" && declaration !== null
            && typeof (declaration as { name?: unknown }).name === "string") {
            names.add((declaration as { name: string }).name);
          }
        }
      }
    }
  }
  return [...names];
}

function appendCaptureRecord(metadata: ProviderRequestCaptureMetadata, record: ProviderRequestCaptureRecord): void {
  const directory = captureDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const filePath = getProviderRequestCapturePath(metadata.sessionId, directory);
  appendFileSync(filePath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  chmodSync(filePath, 0o600);
}

/** Capture the final API payload after provider serialization and earlier extension rewrites. */
function captureProviderPayload(
  metadata: ProviderRequestCaptureMetadata,
  requestIndex: number,
  payloadIndex: number,
  model: ProviderRequestModel,
  effectiveSystemPrompt: string,
  payload: unknown,
): void {
  try {
    const source = payloadRecord(payload);
    const resolvedSystemPrompt = payloadSystemPrompt(source, effectiveSystemPrompt);
    persistEffectivePromptSnapshot(metadata, resolvedSystemPrompt);
    if (!isProviderRequestCaptureEnabled()) return;
    const sanitizedPayload = sanitizeCaptureValue(payload);
    const sanitizedMessages = sanitizeCaptureValue(payloadMessages(source)) as unknown[];
    const serializedMessages = JSON.stringify(sanitizedMessages) ?? "[]";
    const serializedPayload = JSON.stringify(sanitizedPayload) ?? "undefined";
    const record: ProviderRequestCaptureRecord = {
      version: 1,
      sessionId: metadata.sessionId,
      role: metadata.role,
      runtimeId: runtimeId(metadata.modelRuntime),
      requestIndex,
      stage: "provider-payload",
      payloadIndex,
      capturedAt: Date.now(),
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      systemPrompt: sanitizeCaptureValue(resolvedSystemPrompt) as string,
      systemPromptSha256: sha256(resolvedSystemPrompt),
      messagesSha256: sha256(serializedMessages),
      toolNames: payloadToolNames(source),
      messages: sanitizedMessages,
      providerPayload: sanitizedPayload,
      providerPayloadSha256: sha256(serializedPayload),
    };
    appendCaptureRecord(metadata, record);
  } catch {
    // Capture is diagnostic only and must never change the provider request.
  }
}

function handleProviderRequestCapture(
  metadata: ProviderRequestCaptureMetadata,
  payload: unknown,
  model: ProviderRequestModel | undefined,
  getSystemPrompt: () => string,
): void {
  const state = captureState(metadata);
  const resolvedModel = model ?? state.currentModel;
  if (isAuxiliaryProviderPayload(payload, getSystemPrompt)) return;
  if (!resolvedModel) {
    try {
      const fallbackPrompt = payloadSystemPrompt(payloadRecord(payload), getSystemPrompt());
      persistEffectivePromptSnapshot(metadata, fallbackPrompt);
    } catch {
      // Snapshot diagnostics must never break a provider request when model metadata is absent.
    }
    return;
  }
  state.payloadIndex += 1;
  let effectiveSystemPrompt = "";
  try {
    effectiveSystemPrompt = getSystemPrompt();
  } catch {
    // Capture is diagnostic only; a context inspection failure must not block the request.
  }
  captureProviderPayload(
    metadata,
    state.requestIndex,
    state.payloadIndex,
    resolvedModel,
    effectiveSystemPrompt,
    payload,
  );
}

/** Register the last extension hook before the provider sends its serialized request body. */
export function createProviderRequestCaptureExtension(metadata: ProviderRequestCaptureMetadata): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("before_provider_request", (event, context) => {
      handleProviderRequestCapture(metadata, event.payload, context.model, () => context.getSystemPrompt());
    });
  };
}

/**
 * Drive the exact extension handler from a deterministic fake provider in integration
 * tests. The SDK's StreamFn callback contract differs across versions; tests should
 * exercise our event handler without depending on an adapter-specific callback shape.
 */
export function dispatchProviderRequestCaptureForTesting(
  agent: CapturableAgent,
  payload: unknown,
  model: ProviderRequestModel,
  effectiveSystemPrompt: string,
): void {
  const marked = agent as CapturableAgent & Record<symbol, unknown>;
  const metadata = marked[METADATA_MARK] as ProviderRequestCaptureMetadata | undefined;
  if (!metadata || marked[INSTALLATION_MARK] !== true) {
    throw new Error("Provider request capture is not installed on this agent");
  }
  handleProviderRequestCapture(metadata, payload, model, () => effectiveSystemPrompt);
}

/** Capture the exact normalized transcript passed from Pi's agent loop to Models.streamSimple. */
export function captureProviderRequest(
  metadata: ProviderRequestCaptureMetadata,
  requestIndex: number,
  model: ProviderRequestModel,
  context: ProviderRequestContext,
): ProviderRequestCaptureRecord | null {
  if (!isProviderRequestCaptureEnabled()) return null;
  try {
    const systemPrompt = getCurrentSystemPrompt(context.messages as never);
    const messages = sanitizeCaptureValue(context.messages) as unknown[];
    const serializedMessages = JSON.stringify(messages) ?? "[]";
    const systemMessages = context.messages.filter((message) => (
      typeof message === "object" && message !== null && (message as { role?: unknown }).role === "system"
    )) as Array<{ toolsAdded?: Array<{ name?: unknown }> }>;
    const record: ProviderRequestCaptureRecord = {
      version: 1,
      sessionId: metadata.sessionId,
      role: metadata.role,
      runtimeId: runtimeId(metadata.modelRuntime),
      requestIndex,
      stage: "agent-input",
      capturedAt: Date.now(),
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      systemPrompt: sanitizeCaptureValue(systemPrompt) as string,
      systemPromptSha256: sha256(systemPrompt),
      messagesSha256: sha256(serializedMessages),
      toolNames: [...new Set(systemMessages.flatMap((message) => (
        (message.toolsAdded ?? []).map((tool) => typeof tool.name === "string" ? tool.name : "").filter(Boolean)
      )))],
      messages,
    };
    appendCaptureRecord(metadata, record);
    return record;
  } catch {
    // Observability must never change whether a provider request is sent.
    return null;
  }
}

/** Wrap an agent's stream function at the normalized provider-input boundary. */
export function wrapProviderRequestStreamFunction(
  original: StreamFn,
  metadata: ProviderRequestCaptureMetadata,
): StreamFn {
  return (model, context, options) => {
    if (isAuxiliaryRequestContext(context)) return original(model, context, options);
    const state = captureState(metadata);
    state.requestIndex += 1;
    state.payloadIndex = 0;
    state.currentModel = model;
    if (isProviderRequestCaptureEnabled()) {
      captureProviderRequest(metadata, state.requestIndex, model, context);
    }
    // Keep the SDK's onPayload callback untouched: it dispatches before_provider_request
    // after the provider adapter has serialized the final request payload.
    return original(model, context, options);
  };
}
/** Install once per Agent; the wrapper is per-session even when ModelRuntime is shared. */
export function installProviderRequestCapture(
  agent: CapturableAgent,
  metadata: ProviderRequestCaptureMetadata,
): void {
  const marked = agent as CapturableAgent & Record<symbol, unknown>;
  if (marked[INSTALLATION_MARK] === true) return;
  agent.streamFunction = wrapProviderRequestStreamFunction(agent.streamFunction, metadata);
  Object.defineProperty(marked, METADATA_MARK, { value: metadata, configurable: false });
  Object.defineProperty(marked, INSTALLATION_MARK, { value: true, configurable: false });
}

/** Replace only the underlying stream implementation while retaining the session's capture state. */
export function replaceProviderRequestStreamFunctionForTesting(agent: CapturableAgent, original: StreamFn): void {
  const marked = agent as CapturableAgent & Record<symbol, unknown>;
  const metadata = marked[METADATA_MARK] as ProviderRequestCaptureMetadata | undefined;
  if (!metadata || marked[INSTALLATION_MARK] !== true) {
    throw new Error("Provider request capture is not installed on this agent");
  }
  agent.streamFunction = wrapProviderRequestStreamFunction(original, metadata);
}
