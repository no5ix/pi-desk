import { createEventBus, type EventBusController, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ExtensionUIContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import type { ExtensionWorkerToolInfo } from "./plugin-worker-types";
import { createPluginWorkerEventBus, type PluginWorkerEventBus } from "./plugin-event-bus.ts";
import { createCustomUiRefreshCoordinator } from "./custom-ui-refresh.ts";

type HostRequestContext = SessionContextLike & {
  signal?: AbortSignal;
  ui?: ExtensionUIContext;
};

type CustomUiAction = {
  type?: string;
  uiId?: string;
  result?: unknown;
  options?: Record<string, unknown>;
};
type CustomUiContext = HostRequestContext;
type WorkerAction = CustomUiAction & Record<string, unknown>;
type HostRequestFrame = { method?: string; args?: WorkerAction };
type WorkerResponse = {
  events?: string[];
  busEvents?: string[];
  registrations?: {
    tools?: ExtensionWorkerToolInfo[];
    commands?: Array<{ name: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }>;
    shortcuts?: Array<{ key: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }>;
  };
  errors?: unknown[];
  result?: unknown;
  actions?: unknown;
  [key: string]: unknown;
  extensions?: Array<{ path?: string; hostOwned?: boolean; busEvents?: string[]; events?: string[]; sourceInfo?: unknown }>;
  subscriptions?: Array<{ channel: string; sourcePath: string; hostOwnedCount: number; workerCount: number }>;
};

type CustomUiState = {
  done(value: unknown): void;
  requestRender(): void;
  dispose(): void;
  close(result: unknown): void;
  readonly finished: boolean;
};

const FORWARDED_EVENTS = [
  "project_trust", "session_start", "session_info_changed", "session_before_switch",
  "session_before_fork", "session_before_compact", "session_compact", "session_compact_failed",
  "session_shutdown", "session_before_tree", "session_tree", "mcp_servers_change",
  "cache_warming_decision", "agent_start", "agent_end", "agent_before_settle", "agent_settled", "turn_start",
  "turn_end", "before_agent_start", "input", "context", "context_with_system",
  "tool_call", "tool_result", "tool_execution_start", "tool_execution_update",
  "tool_execution_end", "message_start", "message_update", "message_end",
  "model_select", "thinking_level_select", "before_provider_request", "before_provider_headers",
  "after_provider_response", "provider_stream_event", "ui_prompt_start", "ui_prompt_end",
  "user_bash", "resources_discover",
] as const;

function reportWorkerErrors(value: unknown): void {
  const errors = value && typeof value === "object"
    ? (value as { errors?: unknown }).errors
    : undefined;
  if (Array.isArray(errors) && errors.length > 0) {
    console.error("sandboxed plugin worker reported errors:", errors);
  }
}

function serializableValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  const encoded = JSON.stringify({ value });
  if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw new Error("plugin event payload is too large");
  const decoded = JSON.parse(encoded) as { value?: unknown };
  if (!Object.prototype.hasOwnProperty.call(decoded, "value")) throw new Error("plugin event payload is not serializable");
  return decoded.value;
}

function serializable(value: unknown): Record<string, unknown> {
  try {
    const encoded = JSON.stringify(value ?? {});
    if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) return { truncated: true };
    const decoded = JSON.parse(encoded);
    return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : {};
  } catch {
    return {};
  }
}

/**
 * The SDK's extension runtime answers action methods (getSettings, getActiveTools,
 * getAllTools, getCommands) only after the loader binds the runtime; calling one
 * during extension loading throws "Extension runtime not initialized.". Use this
 * around every such read that can run while this inline extension is loading, and
 * keep the load-time fallback small: the value is re-read and pushed after bind.
 */
function loadSafe<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function rehydrateSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rehydrateSchema);
  if (!value || typeof value !== "object") return value;
  const schema: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)
      && child && typeof child === "object" && !Array.isArray(child)) {
      schema[key] = Object.fromEntries(Object.entries(child).map(([name, nested]) => [name, rehydrateSchema(nested)]));
    } else if (["items", "contains", "additionalProperties", "propertyNames", "not", "if", "then", "else"].includes(key)) {
      schema[key] = rehydrateSchema(child);
    } else if (["anyOf", "oneOf", "allOf", "prefixItems"].includes(key)) {
      schema[key] = Array.isArray(child) ? child.map(rehydrateSchema) : child;
    } else {
      schema[key] = child;
    }
  }
  // Type.Unsafe restores the non-serializable TypeBox marker after the schema
  // crosses the JSON IPC boundary. Nested schemas are rehydrated recursively.
  return Type.Unsafe(schema);
}

type SessionContextLike = {
  sessionManager?: {
    getSessionId?: () => string;
    getLeafId?: () => string | null | undefined;
    getEntries?: () => unknown;
    getBranch?: () => unknown;
  };
  modelRegistry?: ExtensionContext["modelRegistry"];
  model?: unknown;
  scopedModels?: ExtensionContext["scopedModels"];
  isProjectTrusted?: () => boolean;
  hasUI?: boolean;
  isIdle?: () => boolean;
};
type DynamicExtensionApi = ExtensionAPI & {
  getCommands?: () => Array<{ name: string }>;
  getSettings?: () => unknown;
  refreshTools?: () => void;
};

function sessionContext(ctx: SessionContextLike, pi?: ExtensionAPI): Record<string, unknown> {
  let entries: unknown[] = [];
  try {
    const current = ctx?.sessionManager?.getEntries?.();
    if (Array.isArray(current)) {
      const bounded = current.slice(-300);
      while (bounded.length && Buffer.byteLength(JSON.stringify(bounded)) > 3 * 1024 * 1024) bounded.splice(0, Math.max(1, Math.floor(bounded.length / 4)));
      entries = JSON.parse(JSON.stringify(bounded));
    }
  } catch { /* a plugin receives an empty context snapshot rather than breaking the parent turn */ }
  let branchEntries: unknown[] = entries;
  try {
    const currentBranch = ctx?.sessionManager?.getBranch?.();
    if (Array.isArray(currentBranch)) {
      const bounded = currentBranch.slice(-300);
      while (bounded.length && Buffer.byteLength(JSON.stringify(bounded)) > 3 * 1024 * 1024) {
        bounded.splice(0, Math.max(1, Math.floor(bounded.length / 4)));
      }
      branchEntries = JSON.parse(JSON.stringify(bounded));
    }
  } catch { /* fall back to the bounded entry snapshot */ }
  const safeSnapshot = (value: unknown, maxBytes = 2 * 1024 * 1024): unknown => {
    try {
      const encoded = JSON.stringify(value ?? null);
      if (Buffer.byteLength(encoded) > maxBytes) return undefined;
      return JSON.parse(encoded);
    } catch { return undefined; }
  };
  const modelRegistry = ctx?.modelRegistry;
  const sanitizeModel = (model: unknown) => {
    if (!model || typeof model !== "object") return undefined;
    const candidate = model as {
      provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown; thinkingLevelMap?: unknown;
    };
    if (typeof candidate.provider !== "string" || typeof candidate.id !== "string") return undefined;
    return {
      provider: candidate.provider,
      id: candidate.id,
      ...(typeof candidate.name === "string" ? { name: candidate.name } : {}),
      ...(typeof candidate.reasoning === "boolean" ? { reasoning: candidate.reasoning } : {}),
      ...(candidate.thinkingLevelMap && typeof candidate.thinkingLevelMap === "object" && !Array.isArray(candidate.thinkingLevelMap)
        ? { thinkingLevelMap: safeSnapshot(candidate.thinkingLevelMap, 8 * 1024) }
        : {}),
    };
  };
  const models = (modelRegistry?.getAll?.() ?? []).slice(0, 1000).map(sanitizeModel).filter(Boolean);
  const availableModels = (modelRegistry?.getAvailable?.() ?? []).slice(0, 1000).map(sanitizeModel).filter(Boolean);
  const scopedModels = (ctx?.scopedModels ?? []).slice(0, 500)
    .map((item: unknown) => ({ model: sanitizeModel((item as { model?: unknown })?.model) }))
    .filter((item) => item.model);
  return {
    sessionId: ctx?.sessionManager?.getSessionId?.(),
    leafId: ctx?.sessionManager?.getLeafId?.(),
    sessionEntries: entries,
    sessionBranch: branchEntries,
    activeTools: (() => { try { return pi?.getActiveTools?.() ?? []; } catch { return []; } })(),
    allTools: (() => { try { return (pi?.getAllTools?.() ?? []).map((tool) => (tool as { name?: unknown }).name).filter((name: unknown) => typeof name === "string"); } catch { return []; } })(),
    commandNames: (() => { try { return (((pi as DynamicExtensionApi)?.getCommands?.() ?? []) as Array<{ name: string }>).map((command) => command.name); } catch { return []; } })(),
    model: sanitizeModel(ctx?.model),
    models,
    availableModels,
    scopedModels,
    projectTrusted: (() => { try { return ctx?.isProjectTrusted?.() === true; } catch { return false; } })(),
    hasUI: ctx?.hasUI === true,
    isIdle: (() => {
      try {
        return typeof ctx?.isIdle === "function" ? ctx.isIdle() === true : ctx?.isIdle === true;
      } catch { return false; }
    })(),
  };
}

async function handleWorkerHostRequest(frame: HostRequestFrame, ctx?: HostRequestContext, pi?: ExtensionAPI, onWorkerAction?: (action: WorkerAction, ctx?: HostRequestContext) => unknown, runtimeApiBridgeToken?: string, internalApiAuthorizationToken?: string, signal?: AbortSignal, caller?: { toolName: string; sourcePath?: string }, getRuntimeApiGateway?: () => ToolDefinition | undefined, workerEventBus?: PluginWorkerEventBus): Promise<unknown> {
  const args = frame?.args ?? {};
  const opts = args.opts && typeof args.opts === "object" ? { ...args.opts, signal: ctx?.signal } : { signal: ctx?.signal };
  if (frame.method === "runtime.api.call") {
    if (!pi) throw new Error("runtime API call has no parent runtime");
    // This is a trusted worker-to-host dispatch, not a model-issued
    // run_unsandboxed call. The gateway's active-tool selection must not disable
    // plugin-owned host APIs: doing so breaks extensions whenever the user hides
    // the optional agent-facing gateway tool. Owner-path authorization below is
    // the actual capability boundary for this dispatch.
    const gateway = getRuntimeApiGateway?.();
    if (!gateway || typeof gateway.execute !== "function") {
      throw new Error("the parent unsandboxed API gateway is not registered");
    }
    if (typeof runtimeApiBridgeToken !== "string" || runtimeApiBridgeToken.length === 0) {
      throw new Error("the parent unsandboxed API bridge credential is unavailable");
    }
    const apiName = String(args.name ?? "");
    const apiArguments = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
      ? { ...args.arguments }
      : {};
    const response = await gateway.execute(
      "worker-runtime-api:" + (apiName || "unknown"),
      {
        calls: [{ tool: apiName, arguments: apiArguments }],
        includeRawResults: true,
        bridgeToken: runtimeApiBridgeToken,
        ...(typeof caller?.sourcePath === "string"
          ? { workerSourcePath: caller.sourcePath }
          : typeof args.__piDeskWorkerSourcePath === "string"
            ? { workerSourcePath: args.__piDeskWorkerSourcePath }
            : {}),
        ...(internalApiAuthorizationToken ? { internalApiToken: internalApiAuthorizationToken } : {}),
      },
      signal ?? ctx?.signal,
      undefined,
      ctx as ExtensionToolContext,
    );
    const first = (response as {
      structuredContent?: { results?: Array<{ isError?: boolean; error?: unknown; result?: unknown; resultWasUndefined?: boolean }> };
    })?.structuredContent?.results?.[0];
    if (!first || first.isError === true || first.error) {
      throw new Error(String(first?.error ?? "runtime API call failed without a result"));
    }
    if (!Object.prototype.hasOwnProperty.call(first, "result")) {
      throw new Error("runtime API gateway did not return the requested raw result");
    }
    // JSON-shaped tool envelopes cannot carry undefined as a value. The gateway
    // marks that case explicitly so a void-returning host API keeps its original
    // semantics instead of being silently converted to null.
    return first.resultWasUndefined === true ? undefined : first.result;
  }
  if (frame.method === "host.event") {
    const event = String(args.event ?? "");
    if (event === "__piDeskPluginSubscription") {
      const payload = args.payload as { schema_version?: unknown; channel?: unknown; hostOwned?: unknown; sourcePath?: unknown; removed?: unknown } | undefined;
      if (payload?.schema_version !== "pi-desk.plugin-subscription.v1"
        || typeof payload?.hostOwned !== "boolean" || typeof payload?.removed !== "boolean"
        || typeof payload?.sourcePath !== "string" || !payload.sourcePath.startsWith("/")
        || payload.sourcePath.includes("\0") || payload.sourcePath.length > 4096) {
        throw new Error("invalid plugin subscription payload");
      }
      const channel = String(payload?.channel ?? "");
      if (!channel || channel.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(channel)) {
        throw new Error("invalid plugin subscription channel");
      }
      workerEventBus?.updateSubscription(
        channel,
        payload?.hostOwned === true,
        typeof payload?.sourcePath === "string" ? payload.sourcePath : undefined,
        payload?.removed === true,
      );
      return true;
    }
    if (!event || event.length > 160) throw new Error("invalid plugin worker event channel");
    const payload = args.payload;
    // The routed bus marks this emission so the parent lifecycle replay cannot
    // send it straight back into the same worker.
    if (workerEventBus) workerEventBus.emitFromWorker(event, payload);
    else {
      const parentBus = pi?.events as { emit(channel: string, payload: unknown): void } | undefined;
      parentBus?.emit(event, payload);
    }
    return true;
  }
  if (frame.method === "host.action") {
    if (!pi) throw new Error("plugin host action has no parent runtime");
    if (onWorkerAction) {
      const handled = await onWorkerAction(args, ctx);
      if (handled && typeof handled === "object" && "__piDeskPluginWorkerHandled" in handled) {
        return (handled as { result?: unknown }).result;
      }
      if (handled) return true;
    }
    applyWorkerActions([args], pi, ctx);
    return true;
  }
  const resolveAllowedModel = () => {
    const provider = String(args.provider ?? "");
    const id = String(args.id ?? "");
    const available = ctx?.modelRegistry?.getAvailable?.() ?? [];
    const model = available.find((item) => item?.provider === provider && item?.id === id);
    if (!model) return undefined;
    const scoped = ctx?.scopedModels ?? [];
    if (scoped.length > 0 && !scoped.some((item) => item?.model?.provider === provider && item?.model?.id === id)) return undefined;
    return model;
  };
  if (frame.method === "model.hasAuth") {
    if (!ctx?.modelRegistry) throw new Error("model authentication requires a parent session context");
    const model = resolveAllowedModel();
    if (!model) return { ok: false, error: "model is unavailable or outside the session's enabled model scope" };
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    return auth?.ok === true ? { ok: true } : { ok: false, error: auth?.error ?? "model authentication unavailable" };
  }
  if (frame.method === "model.streamSimple") {
    if (!ctx?.modelRegistry) throw new Error("model streaming requires a parent session context");
    const model = resolveAllowedModel();
    if (!model) throw new Error("requested model is unavailable or outside the session's enabled model scope");
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (auth?.ok !== true) throw new Error(auth?.error ?? "model authentication unavailable");
    const stream = ctx.modelRegistry.streamSimple(model, args.context as Parameters<typeof ctx.modelRegistry.streamSimple>[1], {
      sessionId: ctx.sessionManager?.getSessionId?.(),
      cacheRetention: args.options?.cacheRetention,
      reasoning: args.options?.reasoning,
      signal: ctx.signal,
    } as Parameters<typeof ctx.modelRegistry.streamSimple>[2]);
    return stream.result();
  }
  if (!ctx?.hasUI || !ctx?.ui) {
    if (frame.method === "ui.confirm") return false;
    return undefined;
  }
  switch (frame.method) {
    case "ui.select":
      return ctx.ui.select(String(args.title ?? ""), Array.isArray(args.options) ? args.options.map(String) : [], opts);
    case "ui.confirm":
      return ctx.ui.confirm(String(args.title ?? ""), String(args.message ?? ""), opts);
    case "ui.input":
      return ctx.ui.input(String(args.title ?? ""), args.placeholder == null ? undefined : String(args.placeholder), opts);
    case "ui.editor":
      return ctx.ui.editor(String(args.title ?? ""), args.prefill == null ? undefined : String(args.prefill));
    default:
      throw new Error("unsupported sandboxed plugin host request: " + String(frame.method));
  }
}

function applyWorkerActions(actions: unknown, pi: ExtensionAPI, ctx?: HostRequestContext): void {
  if (!Array.isArray(actions)) return;
  for (const action of actions as WorkerAction[]) {
    try {
      switch (action.type) {
        case "sendMessage": pi.sendMessage?.(action.message as Parameters<ExtensionAPI["sendMessage"]>[0], action.options as Parameters<ExtensionAPI["sendMessage"]>[1]); break;
        case "sendUserMessage": pi.sendUserMessage?.(action.content as Parameters<ExtensionAPI["sendUserMessage"]>[0], action.options as Parameters<ExtensionAPI["sendUserMessage"]>[1]); break;
        case "appendEntry": pi.appendEntry?.(String(action.customType ?? ""), action.data); break;
        case "appendUsage": pi.appendUsage?.(action.usage as Parameters<ExtensionAPI["appendUsage"]>[0]); break;
        case "setActiveTools": {
          const base = new Set<string>(Array.isArray(action.baseTools) ? action.baseTools.filter((name: unknown): name is string => typeof name === "string") : []);
          const requested = new Set<string>(Array.isArray(action.tools) ? action.tools.filter((name: unknown): name is string => typeof name === "string") : []);
          const added = [...requested].filter((name) => !base.has(name));
          const removed = new Set([...base].filter((name) => !requested.has(name)));
          // The bridge's `session_start` handler can answer with this action while the
          // inline extension is still loading, and the loader refuses every runtime read
          // then ("Extension runtime not initialized", and the model-registry read behind
          // it). Fall back to the base list the worker declared for its own change - the
          // requested list is the answer - and let the value re-read after bind.
          const current = loadSafe(() => pi.getActiveTools(), [...base]);
          const next = current.filter((name) => !removed.has(name));
          for (const name of added) if (!next.includes(name)) next.push(name);
          pi.setActiveTools?.(next);
          break;
        }
        case "refreshTools": (pi as DynamicExtensionApi).refreshTools?.(); break;
        case "setSessionName": pi.setSessionName?.(String(action.name ?? "")); break;
        case "setLabel": pi.setLabel?.(String(action.targetId ?? ""), action.label == null ? undefined : String(action.label)); break;
        case "notify": ctx?.ui?.notify?.(String(action.message ?? ""), action.level as "info" | "warning" | "error" | undefined); break;
        case "setStatus": ctx?.ui?.setStatus?.(String(action.key ?? "plugin"), action.value == null ? undefined : String(action.value)); break;
        case "setWorkingMessage": ctx?.ui?.setWorkingMessage?.(action.message == null ? undefined : String(action.message)); break;
        case "setWorkingVisible": ctx?.ui?.setWorkingVisible?.(action.visible === true); break;
        case "setWorkingIndicator": ctx?.ui?.setWorkingIndicator?.(action.options as Parameters<ExtensionUIContext["setWorkingIndicator"]>[0]); break;
        case "setHiddenThinkingLabel": ctx?.ui?.setHiddenThinkingLabel?.(action.label == null ? undefined : String(action.label)); break;
        case "setWidget": ctx?.ui?.setWidget?.(String(action.key ?? "plugin"), action.content as string[] | undefined, action.options as Parameters<ExtensionUIContext["setWidget"]>[2]); break;
        case "setTitle": ctx?.ui?.setTitle?.(String(action.title ?? "")); break;
      }
    } catch (error) {
      console.error("sandboxed plugin host action failed:", error);
    }
  }
}

function unwrapWorkerEnvelope(value: unknown, pi: ExtensionAPI, ctx?: HostRequestContext): unknown {
  if (!value || typeof value !== "object" || (value as { __piDeskPluginWorkerEnvelope?: unknown }).__piDeskPluginWorkerEnvelope !== 1) return value;
  const envelope = value as { actions?: unknown; result?: unknown };
  applyWorkerActions(envelope.actions, pi, ctx);
  return envelope.result;
}

function applyAutocompleteCompletion(lines: string[], cursorLine: number, cursorCol: number, item: { value?: unknown; label?: unknown }, prefix: string) {
  const currentLine = lines[cursorLine] ?? "";
  const beforePrefix = currentLine.slice(0, Math.max(0, cursorCol - prefix.length));
  const afterCursor = currentLine.slice(cursorCol);
  const isQuotedPrefix = prefix.startsWith('"') || prefix.startsWith('@"');
  const hasLeadingQuoteAfterCursor = afterCursor.startsWith('"');
  const value = String(item?.value ?? "");
  const hasTrailingQuoteInItem = value.endsWith('"');
  let adjustedAfterCursor = afterCursor;
  if (isQuotedPrefix && hasLeadingQuoteAfterCursor) adjustedAfterCursor = afterCursor.slice(1);
  else if (!isQuotedPrefix && hasLeadingQuoteAfterCursor && hasTrailingQuoteInItem) adjustedAfterCursor = afterCursor.slice(1);
  const isDirectory = String(item?.label ?? "").endsWith("/");
  const suffix = isDirectory ? "" : " ";
  const nextLines = [...lines];
  nextLines[cursorLine] = beforePrefix + value + suffix + adjustedAfterCursor;
  const cursorOffset = isDirectory && hasTrailingQuoteInItem ? value.length - 1 : value.length;
  return { lines: nextLines, cursorLine, cursorCol: beforePrefix.length + cursorOffset + suffix.length };
}

function mergeEventResults(event: string, results: unknown[]): unknown {
  if (results.length === 0) return undefined;
  const values = results.filter((value) => value && typeof value === "object") as Record<string, unknown>[];
  if (event === "tool_call") return values.find((value) => value.block === true);
  if (event === "input") {
    const handled = values.find((value) => value.action === "handled");
    if (handled) return handled;
    return values.filter((value) => value.action === "transform").at(-1) ?? undefined;
  }
  if (event === "context" || event === "context_with_system") {
    const messages = values.flatMap((value) => Array.isArray(value.messages) ? value.messages : []);
    const systemPrompts = values.map((value) => value.systemPrompt).filter((value): value is string => typeof value === "string" && value.length > 0);
    if (!messages.length && !systemPrompts.length) return undefined;
    return {
      ...(messages.length ? { messages } : {}),
      ...(systemPrompts.length ? { systemPrompt: systemPrompts.join("\n\n") } : {}),
    };
  }
  if (event === "before_agent_start") {
    const messages = values.flatMap((value) => value.message ? [value.message] : []);
    const systemPrompt = values.map((value) => value.systemPrompt).filter((value) => typeof value === "string").at(-1);
    return messages.length || systemPrompt ? { ...(messages.length ? { message: messages.at(-1) } : {}), ...(systemPrompt ? { systemPrompt } : {}) } : undefined;
  }
  return values.at(-1);
}

/** Inline extension factory: only serializable metadata enters the runtime. */
export function createPluginWorkerProxyExtension(options: {
  ownerSessionId: string;
  registry: {
    ensureSession(id: string): Promise<void>;
    callPluginWorker(id: string, op: string, payload?: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
    setPluginActionHandler?(id: string, handler: (frame: HostRequestFrame) => Promise<unknown> | unknown): void;
    getGeneration?(id: string): number;
  };
  paths: string[];
  cwd: string;
  allowedRoots: string[];
  projectTrusted: boolean;
  extensionSources?: Array<{ path: string; source?: string; origin?: string; scope?: string }>;
  /** Run the worker's startup hook while the parent ResourceLoader is still building the extension registry. */
  prepareSessionStart?: boolean;
  /** Run the first before_agent_start hook before the SDK snapshots the child tool allowlist. */
  prepareBeforeAgentStart?: boolean;
  /** The delegated task used as the child's first prompt. */
  firstPrompt?: string;
  /** Session snapshot available before the parent AgentSession has been constructed. */
  sessionStartContext?: SessionContextLike;
  /** Opaque parent-only credential for returning raw results; never serialized into the plugin worker. */
  runtimeApiBridgeToken?: string;
  /** Separate parent-only credential for source-scoped internal host APIs. */
  internalApiToken?: string;
  /** Resolve the executable gateway definition; getAllTools() exposes metadata only. */
  getRuntimeApiGateway?: () => ToolDefinition | undefined;
  /** Parent bus to route through; tests and embedders may omit it. */
  eventBus?: EventBusController;
  /** Parent-context invocation for entrypoints whose host API owns their registry. */
  invokeHostTool?: (
    sourcePath: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: unknown) => void) | undefined,
    ctx: HostRequestContext,
    activeTools: readonly string[],
  ) => Promise<unknown>;
  /** Mutable per-session host-owned entrypoint set shared with the parent bridge. */
  hostOwnedPaths?: Set<string>;
  onHostOwnedPaths?: (paths: ReadonlySet<string>) => void;
  invokeHostCommand?: (sourcePath: string, name: string, args: string, ctx: HostRequestContext) => Promise<unknown>;
  invokeHostShortcut?: (sourcePath: string, key: string, ctx: HostRequestContext) => Promise<unknown>;
}) {
  const workerEventChannels = new Set<string>();
  const hostRoutingEnabled = options.hostOwnedPaths !== undefined && options.invokeHostTool !== undefined;
  let emitToWorker: (channel: string, payload: unknown) => Promise<unknown> = async () => {
    throw new Error("plugin worker event bus is not ready");
  };
  const subscriptionOwners = new Map<string, Map<string, { hostOwnedCount: number; workerCount: number }>>();
  const hostOwnedSourceChannels = new Map<string, Map<string, number>>();
  const reconcileWorkerChannels = () => {
    workerEventChannels.clear();
    for (const [channel, owners] of subscriptionOwners) {
      if ((FORWARDED_EVENTS as readonly string[]).includes(channel)) continue;
      if ([...owners.entries()].some(([sourcePath, owner]) => owner.workerCount > 0 && !hostOwnedSourceChannels.has(sourcePath))) workerEventChannels.add(channel);
    }
  };
  const publishHostOwnedPaths = (nextPaths: ReadonlySet<string>) => {
    if (options.hostOwnedPaths) {
      options.hostOwnedPaths.clear();
      for (const path of nextPaths) options.hostOwnedPaths.add(path);
    }
    options.onHostOwnedPaths?.(nextPaths);
  };
  const eventBus: PluginWorkerEventBus = createPluginWorkerEventBus({
    raw: options.eventBus ?? createEventBus(),
    hasWorkerSubscriber: (channel) => workerEventChannels.has(channel) && !(FORWARDED_EVENTS as readonly string[]).includes(channel),
    emitToWorker: (channel, payload) => emitToWorker(channel, payload),
    onWorkerError: (error) => console.error("sandboxed plugin event bus forwarding failed:", error),
    onClearSubscriptions: () => {
      subscriptionOwners.clear();
      hostOwnedSourceChannels.clear();
      workerEventChannels.clear();
    },
    onWorkerSubscription: (channel, hostOwned, sourcePath, removed) => {
      if (!sourcePath) return;
      let owners = subscriptionOwners.get(channel);
      if (!owners) {
        owners = new Map();
        subscriptionOwners.set(channel, owners);
      }
      const owner = owners.get(sourcePath) ?? { hostOwnedCount: 0, workerCount: 0 };
      const countKey = hostOwned ? "hostOwnedCount" : "workerCount";
      owner[countKey] = Math.max(0, owner[countKey] + (removed ? -1 : 1));
      if (owner.hostOwnedCount === 0 && owner.workerCount === 0) owners.delete(sourcePath);
      else owners.set(sourcePath, owner);
      if (owners.size === 0) subscriptionOwners.delete(channel);

      if (hostOwned) {
        let ownedChannels = hostOwnedSourceChannels.get(sourcePath);
        if (!ownedChannels) {
          ownedChannels = new Map();
          hostOwnedSourceChannels.set(sourcePath, ownedChannels);
        }
        const count = Math.max(0, (ownedChannels.get(channel) ?? 0) + (removed ? -1 : 1));
        if (count === 0) ownedChannels.delete(channel);
        else ownedChannels.set(channel, count);
        if (ownedChannels.size === 0) hostOwnedSourceChannels.delete(sourcePath);
      }
      // A single host API subscription promotes the extension entrypoint to
      // host-owned for all of its channels. Reconcile only after that
      // source-level ownership has been updated.
      reconcileWorkerChannels();
      const next = new Set(options.hostOwnedPaths ?? []);
      if (hostOwnedSourceChannels.has(sourcePath)) next.add(sourcePath);
      else next.delete(sourcePath);
      const current = options.hostOwnedPaths ?? new Set<string>();
      const changed = current.size !== next.size || [...current].some((path) => !next.has(path));
      if (changed) publishHostOwnedPaths(next);
    },
  });
  const factory = async (pi: ExtensionAPI) => {
    let latestContext: HostRequestContext | undefined;
    let workerGeneration = -1;
    let loaded: WorkerResponse | undefined;
    let sessionStartEnabled = true;
    let initializationPromise: Promise<WorkerResponse> | undefined;
    const customUiStates = new Map<string, CustomUiState>();
    const handleCustomUiAction = async (action: CustomUiAction, ctx?: CustomUiContext): Promise<unknown> => {
      const uiId = String(action?.uiId ?? "");
      if (!uiId || uiId.length > 160) throw new Error("invalid custom UI id");
      if (action?.type === "customUi.render") {
        customUiStates.get(uiId)?.requestRender?.();
        return true;
      }
      if (action?.type === "customUi.done") {
        customUiStates.get(uiId)?.done?.(action.result ?? null);
        return true;
      }
      if (action?.type !== "customUi.open") return false;
      if (!ctx || !ctx.hasUI || typeof ctx.ui?.custom !== "function") {
        throw new Error("the parent session has no interactive custom UI context");
      }
      if (customUiStates.has(uiId)) throw new Error("custom UI id is already active");
      const callWorker = async (operation: string, args: Record<string, unknown> = {}) => {
        const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
          kind: "customUi", tool: uiId, args: { action: operation, ...args }, context: sessionContext(ctx ?? {}, pi),
        }, { signal: ctx?.signal, onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, ctx?.signal, undefined, options.getRuntimeApiGateway, eventBus) });
        return unwrapWorkerEnvelope(response, pi, ctx);
      };
      let state: CustomUiState | undefined;
      const customUi = ctx.ui?.custom;
      if (typeof customUi !== "function") throw new Error("the parent session has no interactive custom UI context");
      const result = await customUi.call(ctx.ui, (tui: { requestRender(): void }, _theme: unknown, _keybindings: unknown, done: (value: unknown) => void) => {
        let lines: string[] = [];
        let disposed = false;
        let finished = false;
        let hasRefreshed = false;
        let width = 80;
        const refreshCoordinator = createCustomUiRefreshCoordinator({
          isDisposed: () => disposed,
          render: () => callWorker("render", { width }),
          onRender: (value: unknown) => {
            const linesValue = value && typeof value === "object" ? (value as { lines?: unknown }).lines : undefined;
            if (Array.isArray(linesValue)) lines = linesValue.map(String);
            tui.requestRender();
          },
          onError: (error) => {
            if (!disposed) console.error("sandboxed plugin custom UI render failed:", error);
          },
        });
        const refresh = () => {
          if (disposed) return;
          hasRefreshed = true;
          refreshCoordinator.request();
        };
        const component = {
          render: (nextWidth: number) => {
            width = Number.isFinite(nextWidth) ? nextWidth : width;
            if (!hasRefreshed) refresh();
            return lines;
          },
          handleInput: (data: string) => {
            void callWorker("input", { data }).then(() => {
              if (!disposed) refresh();
            }).catch((error) => {
              if (!disposed) console.error("sandboxed plugin custom UI input failed:", error);
            });
          },
          invalidate: refresh,
          dispose: () => {
            if (disposed) return;
            disposed = true;
            refreshCoordinator.cancel();
            customUiStates.delete(uiId);
            if (!finished) void callWorker("dispose").catch((error) => console.error("sandboxed plugin custom UI dispose failed:", error));
          },
        };
        state = {
          done: (value: unknown) => { finished = true; done(value); },
          requestRender: () => tui.requestRender(),
          dispose: component.dispose,
          close: (result: unknown) => {
            if (finished) return;
            component.dispose();
            finished = true;
            done(result);
          },
          get finished() { return finished; },
        };
        customUiStates.set(uiId, state);
        refresh();
        return component;
      }, action.options ?? {});
      try {
        return { __piDeskPluginWorkerHandled: true, result: result ?? null };
      } finally {
        customUiStates.delete(uiId);
        if (state && !state.finished) state.dispose();
      }
    };
    const closeCustomUiStates = () => {
      for (const state of customUiStates.values()) state.close?.("disposed");
      customUiStates.clear();
      eventBus.clearSubscriptions();
    };
    let handlePluginAction: (action: WorkerAction, ctx?: HostRequestContext) => unknown = async (action: WorkerAction, ctx?: HostRequestContext) => {
      if (typeof action?.type === "string" && action.type.startsWith("customUi.")) return handleCustomUiAction(action, ctx);
      return false;
    };
    // Install the fallback before initialization so actions scheduled by an
    // extension's module initializer still have a route after plugins.init resolves.
    options.registry.setPluginActionHandler?.(
      options.ownerSessionId,
      (request: HostRequestFrame) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
    );
    // The SDK forbids action-method reads while this extension is loading, so these
    // seeds carry load-time fallbacks. The worker refreshes activeTools/toolNames/
    // commandNames from the context that accompanies every event and call, and the
    // real merged settings are pushed after bind by syncSettingsAfterBind.
    const initPayload = {
      paths: options.paths,
      cwd: options.cwd,
      allowedRoots: options.allowedRoots,
      projectTrusted: options.projectTrusted,
      // Sandboxed extensions still need the same merged Pi settings as their
      // in-process counterparts (including extension-owned configuration).
      settings: serializable(loadSafe(() => (pi as DynamicExtensionApi).getSettings?.(), {})),
      activeTools: loadSafe(() => pi.getActiveTools(), []),
      toolNames: loadSafe(() => pi.getAllTools().map((tool) => tool.name), []),
      commandNames: loadSafe(() => pi.getCommands().map((command) => command.name), []),
      hostRouting: hostRoutingEnabled,
    };
    let settingsSynced = false;
    const syncSettingsAfterBind = async () => {
      if (settingsSynced) return;
      const settings = loadSafe(() => (pi as DynamicExtensionApi).getSettings?.(), undefined);
      // undefined: still loading (the stub throws); a real settings object is
      // serialized here and the worker receives it through plugins.settings.
      if (settings === undefined) return;
      settingsSynced = true;
      try {
        await options.registry.callPluginWorker(options.ownerSessionId, "plugins.settings", {
          settings: serializable(settings),
        }, {
          onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
        });
      } catch (error) {
        console.error("sandboxed plugin settings sync failed:", error);
      }
    };
    const ensureWorkerReady = async (replaySessionStart = true) => {
      await options.registry.ensureSession(options.ownerSessionId);
      const generation = options.registry.getGeneration?.(options.ownerSessionId) ?? -1;
      if (generation < 0) throw new Error("session plugin worker has no ready executor generation");
      if (workerGeneration !== generation) {
        closeCustomUiStates();
        if (!initializationPromise) {
          initializationPromise = (async () => {
            const previous = loaded;
            const next = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.init", initPayload, {
              onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
            }) as WorkerResponse;
            reportWorkerErrors(next);
            if (previous && JSON.stringify(previous) !== JSON.stringify(next)) {
              throw new Error("sandboxed plugin metadata changed after executor restart; reload this Pi session to refresh its tools");
            }
            if (previous && replaySessionStart && latestContext && sessionStartEnabled) {
              await options.registry.callPluginWorker(options.ownerSessionId, "plugins.event", {
                event: "session_start",
                payload: {},
                context: sessionContext(latestContext ?? {}, pi),
              }, {
                onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
              });
            }
            loaded = next;
            // plugins.init returns the exact listener counts captured inside the
            // worker. Replace the previous generation's snapshot atomically;
            // initial subscriptions are not also streamed as deltas.
            subscriptionOwners.clear();
            hostOwnedSourceChannels.clear();
            if (Array.isArray(next.subscriptions)) {
              for (const subscription of next.subscriptions) {
                const { channel, sourcePath } = subscription;
                if (typeof channel !== "string" || typeof sourcePath !== "string" || !sourcePath) continue;
                const hostOwnedCount = Number.isSafeInteger(subscription.hostOwnedCount)
                  ? Math.max(0, subscription.hostOwnedCount) : 0;
                const workerCount = Number.isSafeInteger(subscription.workerCount)
                  ? Math.max(0, subscription.workerCount) : 0;
                if (hostOwnedCount === 0 && workerCount === 0) continue;
                let owners = subscriptionOwners.get(channel);
                if (!owners) {
                  owners = new Map();
                  subscriptionOwners.set(channel, owners);
                }
                owners.set(sourcePath, { hostOwnedCount, workerCount });
                if (hostOwnedCount > 0) {
                  let channels = hostOwnedSourceChannels.get(sourcePath);
                  if (!channels) {
                    channels = new Map();
                    hostOwnedSourceChannels.set(sourcePath, channels);
                  }
                  channels.set(channel, hostOwnedCount);
                }
              }
            } else {
              // Compatibility for older workers and lightweight registry fakes
              // that only return per-extension event names.
              const extensions = hostRoutingEnabled && Array.isArray(next.extensions)
                ? next.extensions
                : [{ path: "", hostOwned: false, busEvents: next.busEvents ?? next.events ?? [] }];
              for (const extension of extensions) {
                for (const channel of extension.busEvents ?? []) {
                  if (typeof channel !== "string") continue;
                  if (!subscriptionOwners.has(channel)) subscriptionOwners.set(channel, new Map());
                  subscriptionOwners.get(channel)!.set(extension.path ?? "", {
                    hostOwnedCount: extension.hostOwned === true ? 1 : 0,
                    workerCount: extension.hostOwned === true ? 0 : 1,
                  });
                  if (extension.hostOwned === true && typeof extension.path === "string") {
                    if (!hostOwnedSourceChannels.has(extension.path)) hostOwnedSourceChannels.set(extension.path, new Map());
                    hostOwnedSourceChannels.get(extension.path)!.set(channel, 1);
                  }
                }
              }
            }
            if (hostRoutingEnabled && Array.isArray(next.extensions)) {
              sessionStartEnabled = false;
              const nextHostOwnedPaths = new Set<string>();
              for (const extension of next.extensions) {
                if (extension.hostOwned === true && typeof extension.path === "string") {
                  nextHostOwnedPaths.add(extension.path);
                  continue;
                }
                if ((extension.events ?? []).includes("session_start")) sessionStartEnabled = true;
              }
              publishHostOwnedPaths(nextHostOwnedPaths);
            } else {
              sessionStartEnabled = (next.events ?? []).includes("session_start");
            }
            reconcileWorkerChannels();
            workerGeneration = generation;
            return next;
          })().finally(() => { initializationPromise = undefined; });
        }
        await initializationPromise;
      }
      // The first use after the SDK binds the extension runtime can read the real
      // parent settings; deliver them to the worker once.
      await syncSettingsAfterBind();
      return loaded;
    };
    let workerBusQueue: Promise<unknown> = Promise.resolve();
    emitToWorker = (channel: string, payload: unknown) => {
      const requestedGeneration = workerGeneration;
      const run = workerBusQueue.then(async () => {
        await ensureWorkerReady();
        if (requestedGeneration >= 0 && requestedGeneration !== workerGeneration) {
          throw new Error("plugin worker generation changed before a bus event was delivered");
        }
        const deliveryGeneration = workerGeneration;
        const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.bus", {
          event: channel,
          payload: serializableValue(payload),
          context: sessionContext(latestContext ?? {}, pi),
        }, {
          onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
        });
        if (deliveryGeneration !== workerGeneration) {
          throw new Error("plugin worker generation changed during a bus event delivery");
        }
        unwrapWorkerEnvelope(response, pi, latestContext);
        return response;
      });
      workerBusQueue = run.catch(() => undefined);
      return run;
    };
    await ensureWorkerReady();
    let autocompleteRegistered = false;
    handlePluginAction = async (action: WorkerAction, ctx?: HostRequestContext) => {
      if (typeof action?.type === "string" && action.type.startsWith("customUi.")) return handleCustomUiAction(action, ctx);
      if (action?.type !== "registerAutocompleteProvider") return false;
      if (autocompleteRegistered) return true;
      const provider: AutocompleteProvider = {
        triggerCharacters: Array.isArray(action.triggerCharacters) ? action.triggerCharacters.map(String) : ["@"],
        shouldTriggerFileCompletion: () => true,
        getSuggestions: async (lines: string[], cursorLine: number, cursorCol: number, providerOptions: { signal: AbortSignal; force?: boolean }) => {
          const currentCtx = latestContext ?? ctx;
          await ensureWorkerReady();
          const signal = providerOptions.signal;
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "autocomplete", tool: "autocomplete",
            args: { method: "getSuggestions", lines, cursorLine, cursorCol },
            context: sessionContext(currentCtx ?? {}, pi),
          }, {
            ...(signal ? { signal } : {}),
            onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, currentCtx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
          });
          return unwrapWorkerEnvelope(response, pi, currentCtx) as AutocompleteSuggestions | null;
        },
        applyCompletion: (lines: string[], cursorLine: number, cursorCol: number, item: AutocompleteItem, prefix: string) => {
          const result = applyAutocompleteCompletion(lines, cursorLine, cursorCol, item, prefix);
          const currentCtx = latestContext ?? ctx;
          void ensureWorkerReady().then(() => options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "autocomplete", tool: "autocomplete",
            args: { method: "applyCompletion", lines, cursorLine, cursorCol, item, prefix },
            context: sessionContext(currentCtx ?? {}, pi),
          }, {
            onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, currentCtx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
          })).catch((error) => console.error("sandboxed autocomplete completion tracking failed:", error));
          return result;
        },
      };
      ctx?.ui?.addAutocompleteProvider?.(() => provider);
      autocompleteRegistered = true;
      return true;
    };
    // Reserve the generic parent gateway name; it is registered by the
    // session-scoped unsandboxed API extension and must not be replaced by a plugin.
    const workerToolOwners = new Map<string, string | undefined>();
    const registerWorkerTool = (tool: ExtensionWorkerToolInfo) => {
      if (!tool || typeof tool.name !== "string") return;
      if (tool.name === "run_unsandboxed") {
        console.error("sandboxed plugin tool name 'run_unsandboxed' is reserved by Pi Desk; skipping it");
        return;
      }
      const workerSourceInfo = tool.sourceInfo && typeof tool.sourceInfo === "object" ? tool.sourceInfo : undefined;
      const workerSourcePath = typeof workerSourceInfo?.path === "string" ? workerSourceInfo.path : undefined;
      if (workerToolOwners.has(tool.name)) {
        if (workerToolOwners.get(tool.name) !== workerSourcePath) {
          console.error("sandboxed plugin tool name collision between " + (workerToolOwners.get(tool.name) ?? "unknown") + " and " + (workerSourcePath ?? "unknown") + ": " + tool.name);
          return;
        }
        return;
      }
      // The SDK allows extension tools to replace built-ins; pi-fff relies on this for read/grep.
      const configuredSourceInfo = workerSourcePath
        ? options.extensionSources?.find((source) => source.path === workerSourcePath)
        : undefined;
      const sourceInfo = configuredSourceInfo
        ? { ...workerSourceInfo, ...configuredSourceInfo, path: workerSourcePath }
        : workerSourceInfo;
      const isHostOwned = () => hostRoutingEnabled
        && typeof workerSourcePath === "string" && options.hostOwnedPaths?.has(workerSourcePath);
      const workerProxyDefinition = {
        // Explicitly tag this parent-side proxy: it executes in the session worker,
        // never in the unsandboxed runtime registry exposed by run_unsandboxed.
        __piDeskExecutionLocation: "session-worker",
        name: tool.name, label: tool.label, description: tool.description,
        parameters: rehydrateSchema(tool.parameters) as ToolDefinition["parameters"],
        ...(sourceInfo ? { sourceInfo } : {}),
        ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
        ...(tool.promptGuidelines ? { promptGuidelines: tool.promptGuidelines } : {}),
        ...(tool.exposure ? { exposure: tool.exposure as ToolDefinition["exposure"] } : {}),
        ...(tool.namespace ? { namespace: tool.namespace as ToolDefinition["namespace"] } : {}),
        ...(tool.annotations ? { annotations: tool.annotations as ToolDefinition["annotations"] } : {}),
        ...(tool.defaultActive !== undefined ? { defaultActive: tool.defaultActive } : {}),
        ...(tool.loadMode !== undefined ? { loadMode: tool.loadMode as ExtensionWorkerToolInfo["loadMode"] } : {}),
        execute: async (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: (partial: unknown) => void, ctx?: HostRequestContext) => {
          latestContext = ctx;
          await ensureWorkerReady();
          if (isHostOwned()) {
            if (!ctx || !workerSourcePath) throw new Error("host-owned plugin tool requires the parent tool context and source path");
            return options.invokeHostTool!(workerSourcePath, tool.name, params, signal, onUpdate, ctx, loadSafe(() => pi.getActiveTools(), []));
          }
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            tool: tool.name, args: params, toolCallId, context: sessionContext(ctx ?? {}, pi),
          }, { onUpdate, onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, signal, { toolName: tool.name, sourcePath: workerSourcePath }, options.getRuntimeApiGateway, eventBus), ...(signal ? { signal } : {}) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      };
      (workerProxyDefinition.execute as typeof workerProxyDefinition.execute & { __piDeskExecutionLocation?: string }).__piDeskExecutionLocation = "session-worker";
      try {
        pi.registerTool(workerProxyDefinition as unknown as ToolDefinition);
        workerToolOwners.set(tool.name, workerSourcePath);
      } catch (error) {
        console.error("sandboxed plugin tool registration failed (" + tool.name + "):", error);
      }
    };
    // The parent's command list is an action-method read: unavailable while this
    // extension is loading. Seed the conflict set lazily once the runtime is bound;
    // registrations that arrive during load keep only the proxy's own dedupe.
    const workerCommandNames = new Set<string>();
    let parentCommandsLoaded = false;
    const noteParentCommands = () => {
      if (parentCommandsLoaded) return;
      const names = loadSafe(() => pi.getCommands().map((command) => command.name), null);
      if (names === null) return;
      parentCommandsLoaded = true;
      for (const name of names) workerCommandNames.add(name);
    };
    const registeredWorkerCommandNames = new Set<string>();
    const registerWorkerCommand = (command: { name: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }) => {
      if (!command || typeof command.name !== "string" || registeredWorkerCommandNames.has(command.name)) return;
      const isHostOwned = () => hostRoutingEnabled
        && typeof command.sourceInfo?.path === "string" && options.hostOwnedPaths?.has(command.sourceInfo.path);
      if (isHostOwned() && !options.invokeHostCommand) return;
      noteParentCommands();
      if (workerCommandNames.has(command.name)) {
        throw new Error(`sandboxed plugin command "/${command.name}" conflicts with a command already registered in the parent session`);
      }
      workerCommandNames.add(command.name);
      registeredWorkerCommandNames.add(command.name);
      pi.registerCommand(command.name, {
        description: command.description ?? "",
        handler: async (args: string, ctx: HostRequestContext) => {
          latestContext = ctx;
          await ensureWorkerReady();
          if (isHostOwned()) {
            if (!ctx || !command.sourceInfo?.path || !options.invokeHostCommand) {
              throw new Error("host-owned command requires the parent context, source path, and host bridge");
            }
            return options.invokeHostCommand(command.sourceInfo.path, command.name, args, ctx);
          }
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "command", tool: command.name, args: { args }, context: sessionContext(ctx ?? {}, pi),
          }, { onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      } as Parameters<ExtensionAPI["registerCommand"]>[1]);
    };
    const workerShortcutKeys = new Set<string>();
    const registerWorkerShortcut = (shortcut: { key: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }) => {
      if (!shortcut || typeof shortcut.key !== "string" || workerShortcutKeys.has(shortcut.key)) return;
      const isHostOwned = () => hostRoutingEnabled
        && typeof shortcut.sourceInfo?.path === "string" && options.hostOwnedPaths?.has(shortcut.sourceInfo.path);
      if (isHostOwned() && !options.invokeHostShortcut) return;
      workerShortcutKeys.add(shortcut.key);
      pi.registerShortcut(shortcut.key as Parameters<ExtensionAPI["registerShortcut"]>[0], {
        description: shortcut.description ?? "",
        handler: async (ctx: HostRequestContext) => {
          latestContext = ctx;
          await ensureWorkerReady();
          if (isHostOwned()) {
            if (!ctx || !shortcut.sourceInfo?.path || !options.invokeHostShortcut) {
              throw new Error("host-owned shortcut requires the parent context, source path, and host bridge");
            }
            return options.invokeHostShortcut(shortcut.sourceInfo.path, shortcut.key, ctx);
          }
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "shortcut", tool: shortcut.key, args: {}, context: sessionContext(ctx ?? {}, pi),
          }, { onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      } as Parameters<ExtensionAPI["registerShortcut"]>[1]);
    };
    const registerWorkerRegistrations = (registrations: WorkerResponse | undefined, refreshTools = false) => {
      const before = workerToolOwners.size + registeredWorkerCommandNames.size + workerShortcutKeys.size;
      for (const tool of (registrations?.tools ?? []) as ExtensionWorkerToolInfo[]) registerWorkerTool(tool);
      for (const command of (registrations?.commands ?? []) as Array<{ name: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }>) registerWorkerCommand(command);
      for (const shortcut of (registrations?.shortcuts ?? []) as Array<{ key: string; description?: string; hostOwned?: boolean; sourceInfo?: { path?: string } }>) registerWorkerShortcut(shortcut);
      const after = workerToolOwners.size + registeredWorkerCommandNames.size + workerShortcutKeys.size;
      // Tools registered from a forwarded lifecycle hook arrive after the SDK
      // created the session. Rebuild the parent agent's tool surface after adding
      // them so tool search can discover them in the turn that triggered registration.
      if (refreshTools && after > before) (pi as DynamicExtensionApi).refreshTools?.();
    };
    registerWorkerRegistrations(loaded);
    const subscribedEvents = new Set<string>();
    if (hostRoutingEnabled && Array.isArray(loaded?.extensions)) {
      for (const extension of loaded.extensions) {
        if (extension.hostOwned === true) continue;
        for (const event of extension.events ?? extension.busEvents ?? []) subscribedEvents.add(event);
      }
    } else {
      for (const event of loaded?.events ?? []) subscribedEvents.add(event);
    }
    let preplayedSessionStart = false;
    let preplayedSessionStartResponse: WorkerResponse | undefined;
    if (options.prepareSessionStart && subscribedEvents.has("session_start")) {
      // Subagent tool allowlists are resolved immediately after ResourceLoader setup. Some
      // plugins (including Context Mode) only register their agent-facing tools from
      // session_start, so replay that one lifecycle event here, before the SDK snapshots
      // the child's allowed tool names. The real parent session_start is consumed below.
      const bootstrapContext = options.sessionStartContext ?? {
        sessionManager: {
          getSessionId: () => options.ownerSessionId,
          getLeafId: () => undefined,
          getEntries: () => [],
          getBranch: () => [],
        },
        isProjectTrusted: () => options.projectTrusted,
        hasUI: false,
        isIdle: () => true,
      };
      latestContext = bootstrapContext;
      const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.event", {
        event: "session_start",
        payload: { type: "session_start", reason: "startup" },
        context: sessionContext(bootstrapContext, pi),
      }, {
        onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, bootstrapContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
      });
      reportWorkerErrors(response);
      // This is still extension loading: registrations become part of the proxy extension
      // before the ResourceLoader returns it, so later profile selectors see the real tools.
      registerWorkerRegistrations((response as WorkerResponse | undefined)?.registrations);
      preplayedSessionStartResponse = response as WorkerResponse;
      preplayedSessionStart = true;
    }
    let preplayedBeforeAgentStart = false;
    let preplayedBeforeAgentStartResponse: WorkerResponse | undefined;
    if (options.prepareBeforeAgentStart && subscribedEvents.has("before_agent_start")) {
      // Some extensions register their tools from before_agent_start rather than at load
      // or session_start. This is the child's first real turn, so run that hook now with
      // the delegated prompt, cache its prompt result, and consume the SDK's later event.
      const bootstrapContext = options.sessionStartContext ?? {
        sessionManager: {
          getSessionId: () => options.ownerSessionId,
          getLeafId: () => undefined,
          getEntries: () => [],
          getBranch: () => [],
        },
        isProjectTrusted: () => options.projectTrusted,
        hasUI: false,
        isIdle: () => false,
      };
      latestContext = bootstrapContext;
      const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.event", {
        event: "before_agent_start",
        payload: { type: "before_agent_start", prompt: options.firstPrompt ?? "", systemPromptOptions: {} },
        context: sessionContext(bootstrapContext, pi),
      }, {
        onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, bootstrapContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus),
      });
      reportWorkerErrors(response);
      registerWorkerRegistrations((response as WorkerResponse | undefined)?.registrations);
      preplayedBeforeAgentStartResponse = response as WorkerResponse;
      preplayedBeforeAgentStart = true;
    }
    const registerWorkerEvent = pi.on as unknown as (
      event: string,
      handler: (payload: unknown, ctx: HostRequestContext) => Promise<unknown>,
    ) => void;
    for (const event of FORWARDED_EVENTS) {
      if (!subscribedEvents.has(event)) continue;
      registerWorkerEvent(event, async (payload: unknown, ctx: HostRequestContext) => {
        if (eventBus.isWorkerOrigin(event)) return;
        if (event === "session_start" && preplayedSessionStart) {
          preplayedSessionStart = false;
          latestContext = ctx;
          const results = unwrapWorkerEnvelope(preplayedSessionStartResponse, pi, ctx);
          preplayedSessionStartResponse = undefined;
          return mergeEventResults("session_start", Array.isArray(results) ? results : []);
        }
        if (event === "before_agent_start" && preplayedBeforeAgentStart) {
          preplayedBeforeAgentStart = false;
          latestContext = ctx;
          const results = unwrapWorkerEnvelope(preplayedBeforeAgentStartResponse, pi, ctx);
          preplayedBeforeAgentStartResponse = undefined;
          return mergeEventResults("before_agent_start", Array.isArray(results) ? results : []);
        }
        latestContext = ctx;
        await ensureWorkerReady(event !== "session_start");
        const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.event", {
          event,
          payload: serializable(payload),
          context: sessionContext(ctx ?? {}, pi),
        }, { onHostRequest: (request: HostRequestFrame) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway, eventBus) });
        reportWorkerErrors(response);
        // Lifecycle hooks can register tools after asynchronous bridge startup.
        registerWorkerRegistrations((response as WorkerResponse | undefined)?.registrations, true);
        const results = unwrapWorkerEnvelope(response, pi, ctx);
        if (event === "session_shutdown") closeCustomUiStates();
        return mergeEventResults(event, Array.isArray(results) ? results : []);
      });
    }
  };
  (factory as typeof factory & { eventBus: PluginWorkerEventBus }).eventBus = eventBus;
  return factory;
}
