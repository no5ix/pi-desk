import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import type { ExtensionWorkerToolInfo } from "./plugin-worker-types";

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

function rehydrateSchema(value: any): any {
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
  return Type.Unsafe(schema as any);
}

function sessionContext(ctx: any, pi?: ExtensionAPI): Record<string, unknown> {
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
  const safeSnapshot = (value: unknown, maxBytes = 2 * 1024 * 1024): any => {
    try {
      const encoded = JSON.stringify(value ?? null);
      if (Buffer.byteLength(encoded) > maxBytes) return undefined;
      return JSON.parse(encoded);
    } catch { return undefined; }
  };
  const modelRegistry = ctx?.modelRegistry;
  const sanitizeModel = (model: any) => {
    if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
    return {
      provider: model.provider,
      id: model.id,
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(model.thinkingLevelMap && typeof model.thinkingLevelMap === "object"
        ? { thinkingLevelMap: safeSnapshot(model.thinkingLevelMap, 8 * 1024) }
        : {}),
    };
  };
  const models = (modelRegistry?.getAll?.() ?? []).slice(0, 1000).map(sanitizeModel).filter(Boolean);
  const availableModels = (modelRegistry?.getAvailable?.() ?? []).slice(0, 1000).map(sanitizeModel).filter(Boolean);
  const scopedModels = (ctx?.scopedModels ?? []).slice(0, 500)
    .map((item: any) => ({ model: sanitizeModel(item?.model) }))
    .filter((item: any) => item.model);
  return {
    sessionId: ctx?.sessionManager?.getSessionId?.(),
    leafId: ctx?.sessionManager?.getLeafId?.(),
    sessionEntries: entries,
    sessionBranch: branchEntries,
    activeTools: (() => { try { return pi?.getActiveTools?.() ?? []; } catch { return []; } })(),
    allTools: (() => { try { return (pi?.getAllTools?.() ?? []).map((tool: any) => tool.name).filter((name: unknown) => typeof name === "string"); } catch { return []; } })(),
    commandNames: (() => { try { return (((pi as any)?.getCommands?.() ?? []) as Array<{ name: string }>).map((command) => command.name); } catch { return []; } })(),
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

async function handleWorkerHostRequest(frame: any, ctx?: any, pi?: ExtensionAPI, onWorkerAction?: (action: any, ctx: any) => Promise<boolean> | boolean, runtimeApiBridgeToken?: string, internalApiAuthorizationToken?: string, signal?: AbortSignal, caller?: { toolName: string; sourcePath?: string }, getRuntimeApiGateway?: () => ToolDefinition | undefined): Promise<unknown> {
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
      ctx,
    );
    const first = (response as any)?.structuredContent?.results?.[0];
    if (!first || first.isError === true || first.error) {
      throw new Error(first?.error ?? "runtime API call failed without a result");
    }
    if (!Object.prototype.hasOwnProperty.call(first, "result")) {
      throw new Error("runtime API gateway did not return the requested raw result");
    }
    // JSON-shaped tool envelopes cannot carry undefined as a value. The gateway
    // marks that case explicitly so a void-returning host API keeps its original
    // semantics instead of being silently converted to null.
    return first.resultWasUndefined === true ? undefined : first.result;
  }
  if (frame.method === "host.action") {
    if (!pi) throw new Error("plugin host action has no parent runtime");
    if (onWorkerAction && await onWorkerAction(args, ctx)) return true;
    applyWorkerActions([args], pi, ctx);
    return true;
  }
  const resolveAllowedModel = () => {
    const provider = String(args.provider ?? "");
    const id = String(args.id ?? "");
    const available = ctx?.modelRegistry?.getAvailable?.() ?? [];
    const model = available.find((item: any) => item?.provider === provider && item?.id === id);
    if (!model) return undefined;
    const scoped = ctx?.scopedModels ?? [];
    if (scoped.length > 0 && !scoped.some((item: any) => item?.model?.provider === provider && item?.model?.id === id)) return undefined;
    return model;
  };
  if (frame.method === "model.hasAuth") {
    const model = resolveAllowedModel();
    if (!model) return { ok: false, error: "model is unavailable or outside the session's enabled model scope" };
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    return auth?.ok === true ? { ok: true } : { ok: false, error: auth?.error ?? "model authentication unavailable" };
  }
  if (frame.method === "model.streamSimple") {
    const model = resolveAllowedModel();
    if (!model) throw new Error("requested model is unavailable or outside the session's enabled model scope");
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (auth?.ok !== true) throw new Error(auth?.error ?? "model authentication unavailable");
    const stream = ctx.modelRegistry.streamSimple(model, args.context ?? {}, {
      sessionId: ctx.sessionManager?.getSessionId?.(),
      cacheRetention: args.options?.cacheRetention,
      reasoning: args.options?.reasoning,
      signal: ctx.signal,
    });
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

function applyWorkerActions(actions: unknown, pi: ExtensionAPI, ctx?: any): void {
  if (!Array.isArray(actions)) return;
  for (const action of actions as Array<Record<string, any>>) {
    try {
      switch (action.type) {
        case "sendMessage": pi.sendMessage?.(action.message, action.options); break;
        case "sendUserMessage": pi.sendUserMessage?.(action.content, action.options); break;
        case "appendEntry": pi.appendEntry?.(action.customType, action.data); break;
        case "appendUsage": pi.appendUsage?.(action.usage); break;
        case "setActiveTools": {
          const base = new Set<string>(Array.isArray(action.baseTools) ? action.baseTools.filter((name: unknown): name is string => typeof name === "string") : []);
          const requested = new Set<string>(Array.isArray(action.tools) ? action.tools.filter((name: unknown): name is string => typeof name === "string") : []);
          const added = [...requested].filter((name) => !base.has(name));
          const removed = new Set([...base].filter((name) => !requested.has(name)));
          const next = pi.getActiveTools().filter((name) => !removed.has(name));
          for (const name of added) if (!next.includes(name)) next.push(name);
          pi.setActiveTools?.(next);
          break;
        }
        case "refreshTools": (pi as any).refreshTools?.(); break;
        case "setSessionName": pi.setSessionName?.(action.name); break;
        case "setLabel": pi.setLabel?.(action.targetId, action.label); break;
        case "notify": ctx?.ui?.notify?.(String(action.message ?? ""), action.level ?? "info"); break;
        case "setStatus": ctx?.ui?.setStatus?.(String(action.key ?? "plugin"), action.value == null ? undefined : String(action.value)); break;
        case "setWorkingMessage": ctx?.ui?.setWorkingMessage?.(action.message ?? undefined); break;
        case "setWorkingVisible": ctx?.ui?.setWorkingVisible?.(action.visible === true); break;
        case "setWorkingIndicator": ctx?.ui?.setWorkingIndicator?.(action.options ?? undefined); break;
        case "setHiddenThinkingLabel": ctx?.ui?.setHiddenThinkingLabel?.(action.label ?? undefined); break;
        case "setWidget": ctx?.ui?.setWidget?.(String(action.key ?? "plugin"), action.content ?? undefined, action.options ?? undefined); break;
        case "setTitle": ctx?.ui?.setTitle?.(String(action.title ?? "")); break;
      }
    } catch (error) {
      console.error("sandboxed plugin host action failed:", error);
    }
  }
}

function unwrapWorkerEnvelope(value: any, pi: ExtensionAPI, ctx?: any): any {
  if (!value || value.__piDeskPluginWorkerEnvelope !== 1) return value;
  applyWorkerActions(value.actions, pi, ctx);
  return value.result;
}

function applyAutocompleteCompletion(lines: string[], cursorLine: number, cursorCol: number, item: any, prefix: string) {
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
    callPluginWorker(id: string, op: string, payload?: Record<string, unknown>, options?: Record<string, unknown>): Promise<any>;
    setPluginActionHandler?(id: string, handler: (frame: any) => Promise<unknown> | unknown): void;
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
  sessionStartContext?: any;
  /** Opaque parent-only credential for returning raw results; never serialized into the plugin worker. */
  runtimeApiBridgeToken?: string;
  /** Separate parent-only credential for source-scoped internal host APIs. */
  internalApiToken?: string;
  /** Resolve the executable gateway definition; getAllTools() exposes metadata only. */
  getRuntimeApiGateway?: () => ToolDefinition | undefined;
}) {  return async (pi: ExtensionAPI) => {
    let latestContext: any;
    let workerGeneration = -1;
    let loaded: any;
    let initializationPromise: Promise<any> | undefined;
    let handlePluginAction: (action: any, ctx: any) => Promise<boolean> | boolean = async () => false;
    // Install the fallback before initialization so actions scheduled by an
    // extension's module initializer still have a route after plugins.init resolves.
    options.registry.setPluginActionHandler?.(
      options.ownerSessionId,
      (request: any) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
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
      settings: serializable(loadSafe(() => (pi as any).getSettings?.(), {})),
      activeTools: loadSafe(() => pi.getActiveTools(), []),
      toolNames: loadSafe(() => pi.getAllTools().map((tool) => tool.name), []),
      commandNames: loadSafe(() => pi.getCommands().map((command) => command.name), []),
    };
    let settingsSynced = false;
    const syncSettingsAfterBind = async () => {
      if (settingsSynced) return;
      const settings = loadSafe(() => (pi as any).getSettings?.(), undefined);
      // undefined: still loading (the stub throws); a real settings object is
      // serialized here and the worker receives it through plugins.settings.
      if (settings === undefined) return;
      settingsSynced = true;
      try {
        await options.registry.callPluginWorker(options.ownerSessionId, "plugins.settings", {
          settings: serializable(settings),
        }, {
          onHostRequest: (request: any) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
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
        if (!initializationPromise) {
          initializationPromise = (async () => {
            const previous = loaded;
            const next = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.init", initPayload, {
              onHostRequest: (request: any) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
            });
            reportWorkerErrors(next);
            if (previous && JSON.stringify(previous) !== JSON.stringify(next)) {
              throw new Error("sandboxed plugin metadata changed after executor restart; reload this Pi session to refresh its tools");
            }
            if (previous && replaySessionStart && latestContext) {
              await options.registry.callPluginWorker(options.ownerSessionId, "plugins.event", {
                event: "session_start",
                payload: {},
                context: sessionContext(latestContext, pi),
              }, {
                onHostRequest: (request: any) => handleWorkerHostRequest(request, latestContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
              });
            }
            loaded = next;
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
    await ensureWorkerReady();
    let autocompleteRegistered = false;
    handlePluginAction = async (action: any, ctx: any) => {
      if (action?.type !== "registerAutocompleteProvider") return false;
      if (autocompleteRegistered) return true;
      const provider = {
        triggerCharacters: Array.isArray(action.triggerCharacters) ? action.triggerCharacters.map(String) : ["@"],
        shouldTriggerFileCompletion: () => true,
        getSuggestions: async (lines: string[], cursorLine: number, cursorCol: number, signalOrOptions?: any) => {
          const currentCtx = latestContext ?? ctx;
          await ensureWorkerReady();
          const signal = signalOrOptions?.signal ?? (typeof signalOrOptions?.aborted === "boolean" ? signalOrOptions : undefined);
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "autocomplete", tool: "autocomplete",
            args: { method: "getSuggestions", lines, cursorLine, cursorCol },
            context: sessionContext(currentCtx, pi),
          }, {
            ...(signal ? { signal } : {}),
            onHostRequest: (request: any) => handleWorkerHostRequest(request, currentCtx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
          });
          return unwrapWorkerEnvelope(response, pi, currentCtx);
        },
        applyCompletion: (lines: string[], cursorLine: number, cursorCol: number, item: any, prefix: string) => {
          const result = applyAutocompleteCompletion(lines, cursorLine, cursorCol, item, prefix);
          const currentCtx = latestContext ?? ctx;
          void ensureWorkerReady().then(() => options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "autocomplete", tool: "autocomplete",
            args: { method: "applyCompletion", lines, cursorLine, cursorCol, item, prefix },
            context: sessionContext(currentCtx, pi),
          }, {
            onHostRequest: (request: any) => handleWorkerHostRequest(request, currentCtx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
          })).catch((error) => console.error("sandboxed autocomplete completion tracking failed:", error));
          return result;
        },
      };
      ctx?.ui?.addAutocompleteProvider?.(provider as any);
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
      const workerProxyDefinition = {
        // Explicitly tag this parent-side proxy: it executes in the session worker,
        // never in the unsandboxed runtime registry exposed by run_unsandboxed.
        __piDeskExecutionLocation: "session-worker",
        name: tool.name, label: tool.label, description: tool.description,
        parameters: rehydrateSchema(tool.parameters) as any,
        ...(sourceInfo ? { sourceInfo } : {}),
        ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
        ...(tool.promptGuidelines ? { promptGuidelines: tool.promptGuidelines } : {}),
        ...(tool.exposure ? { exposure: tool.exposure as any } : {}),
        ...(tool.namespace ? { namespace: tool.namespace as any } : {}),
        ...(tool.annotations ? { annotations: tool.annotations as any } : {}),
        ...(tool.defaultActive !== undefined ? { defaultActive: tool.defaultActive } : {}),
        ...(tool.loadMode !== undefined ? { loadMode: tool.loadMode as any } : {}),
        execute: async (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: (partial: any) => void, ctx?: any) => {
          latestContext = ctx;
          await ensureWorkerReady();
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            tool: tool.name, args: params, toolCallId, context: sessionContext(ctx, pi),
          }, { onUpdate, onHostRequest: (request: any) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, signal, { toolName: tool.name, sourcePath: workerSourcePath }, options.getRuntimeApiGateway), ...(signal ? { signal } : {}) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      };
      (workerProxyDefinition.execute as any).__piDeskExecutionLocation = "session-worker";
      try {
        pi.registerTool(workerProxyDefinition as any);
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
    const registerWorkerCommand = (command: { name: string; description?: string }) => {
      if (!command || typeof command.name !== "string" || registeredWorkerCommandNames.has(command.name)) return;
      noteParentCommands();
      if (workerCommandNames.has(command.name)) {
        throw new Error(`sandboxed plugin command "/${command.name}" conflicts with a command already registered in the parent session`);
      }
      workerCommandNames.add(command.name);
      registeredWorkerCommandNames.add(command.name);
      pi.registerCommand(command.name, {
        description: command.description ?? "",
        handler: async (args: string, ctx: any) => {
          latestContext = ctx;
          await ensureWorkerReady();
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "command", tool: command.name, args: { args }, context: sessionContext(ctx, pi),
          }, { onHostRequest: (request: any) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      } as any);
    };
    const workerShortcutKeys = new Set<string>();
    const registerWorkerShortcut = (shortcut: { key: string; description?: string }) => {
      if (!shortcut || typeof shortcut.key !== "string" || workerShortcutKeys.has(shortcut.key)) return;
      workerShortcutKeys.add(shortcut.key);
      pi.registerShortcut(shortcut.key as any, {
        description: shortcut.description ?? "",
        handler: async (ctx: any) => {
          latestContext = ctx;
          await ensureWorkerReady();
          const response = await options.registry.callPluginWorker(options.ownerSessionId, "plugins.call", {
            kind: "shortcut", tool: shortcut.key, args: {}, context: sessionContext(ctx, pi),
          }, { onHostRequest: (request: any) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway) });
          return unwrapWorkerEnvelope(response, pi, ctx);
        },
      } as any);
    };
    const registerWorkerRegistrations = (registrations: any, refreshTools = false) => {
      const before = workerToolOwners.size + registeredWorkerCommandNames.size + workerShortcutKeys.size;
      for (const tool of (registrations?.tools ?? []) as ExtensionWorkerToolInfo[]) registerWorkerTool(tool);
      for (const command of (registrations?.commands ?? []) as Array<{ name: string; description?: string }>) registerWorkerCommand(command);
      for (const shortcut of (registrations?.shortcuts ?? []) as Array<{ key: string; description?: string }>) registerWorkerShortcut(shortcut);
      const after = workerToolOwners.size + registeredWorkerCommandNames.size + workerShortcutKeys.size;
      // Tools registered from a forwarded lifecycle hook arrive after the SDK
      // created the session. Rebuild the parent agent's tool surface after adding
      // them so tool search can discover them in the turn that triggered registration.
      if (refreshTools && after > before) (pi as any).refreshTools?.();
    };
    registerWorkerRegistrations(loaded);
    const subscribedEvents = new Set<string>(loaded?.events ?? []);
    let preplayedSessionStart = false;
    let preplayedSessionStartResponse: any;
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
        onHostRequest: (request: any) => handleWorkerHostRequest(request, bootstrapContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
      });
      reportWorkerErrors(response);
      // This is still extension loading: registrations become part of the proxy extension
      // before the ResourceLoader returns it, so later profile selectors see the real tools.
      registerWorkerRegistrations(response?.registrations);
      preplayedSessionStartResponse = response;
      preplayedSessionStart = true;
    }
    let preplayedBeforeAgentStart = false;
    let preplayedBeforeAgentStartResponse: any;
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
        onHostRequest: (request: any) => handleWorkerHostRequest(request, bootstrapContext, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway),
      });
      reportWorkerErrors(response);
      registerWorkerRegistrations(response?.registrations);
      preplayedBeforeAgentStartResponse = response;
      preplayedBeforeAgentStart = true;
    }
    for (const event of FORWARDED_EVENTS) {
      if (!subscribedEvents.has(event)) continue;
      pi.on(event as any, async (payload: unknown, ctx: any) => {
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
          context: sessionContext(ctx, pi),
        }, { onHostRequest: (request: any) => handleWorkerHostRequest(request, ctx, pi, handlePluginAction, options.runtimeApiBridgeToken, options.internalApiToken, undefined, undefined, options.getRuntimeApiGateway) });
        reportWorkerErrors(response);
        // Lifecycle hooks can register tools after asynchronous bridge startup.
        registerWorkerRegistrations(response?.registrations, true);
        const results = unwrapWorkerEnvelope(response, pi, ctx);
        return mergeEventResults(event, Array.isArray(results) ? results : []);
      });
    }
  };
}