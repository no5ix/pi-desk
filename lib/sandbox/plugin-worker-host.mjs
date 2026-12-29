// Extension execution host for the per-session Seatbelt executor.
// This module is imported only by bin/session-executor.mjs, never by the
// shared runtime. It deliberately exposes a small, serializable surface.
import { realpathSync, statSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { PLUGIN_SUBSCRIPTION_EVENT, PLUGIN_SUBSCRIPTION_SCHEMA } from "./plugin-worker-protocol.mjs";

import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}
function resolveAllowedPaths(paths, roots) {
  const canonicalRoots = roots.map((root) => {
    const resolved = realpathSync(root);
    if (!statSync(resolved).isDirectory()) throw new Error("plugin worker approved roots must be directories");
    return resolved;
  });
  return [...new Set(paths.map((path) => {
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) {
      throw new Error("invalid extension entry path");
    }
    const resolved = realpathSync(path);
    if (!statSync(resolved).isFile()) throw new Error("extension entry is not a regular file");
    if (!canonicalRoots.some((root) => inside(root, resolved))) {
      throw new Error("extension entry is outside the session's approved plugin roots");
    }
    return resolved;
  }))];
}

function createWorkerRuntime(state, sendAction, settingsOf = () => ({})) {
  const noop = () => {};
  const record = (type, value = {}) => sendAction(boundedJson({ type, ...value }, "plugin action"));
  const runtime = {
    sendMessage: (message, options) => record("sendMessage", { message, options: options ?? {} }),
    sendUserMessage: (content, options) => record("sendUserMessage", { content, options: options ?? {} }),
    appendEntry: (customType, data) => record("appendEntry", { customType, data }),
    appendUsage: (usage) => record("appendUsage", { usage }),
    setSessionName: (name) => { state.sessionName = name; record("setSessionName", { name }); },
    getSessionName: () => state.sessionName,
    setLabel: (targetId, label) => record("setLabel", { targetId, label }),
    getActiveTools: () => [...state.activeTools],
    getAllTools: () => state.toolNames.map((name) => ({ name })),
    // Sandboxed extensions receive the same merged session settings as in-process
    // plugins. settingsOf reads the live snapshot: the parent pushes the real
    // merged settings after the SDK binds the extension runtime (plugins.settings).
    getSettings: () => settingsOf(),
    setActiveTools: (names) => {
      if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || name.length > 160)) throw new Error("invalid active tool list");
      const baseTools = [...state.activeTools];
      state.activeTools = [...new Set(names)];
      record("setActiveTools", { baseTools, tools: state.activeTools });
    },
    refreshTools: () => record("refreshTools"),
    getCommands: () => state.commandNames.map((name) => ({ name })),
    setModel: async () => false, getThinkingLevel: () => "medium",
    setThinkingLevel: noop, flagValues: new Map(), pendingProviderRegistrations: [],
    pendingNativeProviderRegistrations: [], pendingVirtualModelRegistrations: [],
    mcpServers: { setChangeListener: noop, list: () => [], register: () => { throw new Error("MCP server registration is not bridged into the parent session"); } },
    pendingMcpRegistrations: [],
    pendingNamespaces: new Map(), createContext: noop, assertActive: noop,
    invalidate: noop, trackEventBusSubscription: (fn) => fn,
    reportError: (error) => process.stderr.write("plugin-worker extension error: " + String(error?.error ?? error) + "\\n"),
    registerProvider(name, config, extensionPath) {
      this.pendingProviderRegistrations.push({ name, config, extensionPath });
    },
    registerNativeProvider(provider, extensionPath) {
      this.pendingNativeProviderRegistrations.push({ provider, extensionPath });
    },
    unregisterProvider: noop,
    registerVirtualModel(definition, extensionPath) { this.pendingVirtualModelRegistrations.push({ definition, extensionPath }); },
    unregisterVirtualModel: noop,
  };
  return runtime;
}
function isHostApiChannel(channel) {
  return typeof channel === "string" && /:host:(?:request|response|changed):v\d+$/.test(channel);
}

function toolDefinition(registered) {
  const definition = registered?.definition ?? registered;
  return definition && typeof definition === "object" && typeof definition.name === "string"
    ? definition
    : undefined;
}

function extensionEntryPath(extension) {
  // sourceInfo.path and path preserve the caller-visible entry spelling used
  // for extension ownership metadata. resolvedPath is only the canonical path
  // used for loading and security checks (for example /private/var on macOS).
  const path = extension?.sourceInfo?.path ?? extension?.path ?? extension?.resolvedPath;
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

function boundedJson(value, label) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) throw new Error(label + " exceeds the plugin-worker result limit");
  return JSON.parse(encoded);
}

function applyBaseAutocompleteCompletion(lines, cursorLine, cursorCol, item, prefix) {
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

function makeContext(cwd, signal, snapshot = {}, actions = [], executeToolBridge, trustedFallback = false, tools = [], hostRequest, onEditorComponent, actionScope, customUiHost) {
  // The worker host, not plugin code, attaches the executing extension's identity
  // to privileged runtime API requests. actionScope is set around each tool or
  // lifecycle handler, so event hooks receive the same owner-scoped dispatch as tools.
  const requestHost = (method, args) => {
    if (typeof hostRequest !== "function") throw new Error("plugin host request bridge is unavailable");
    const sourcePath = actionScope?.getStore()?.sourcePath;
    // Never trust a source identity supplied by extension-controlled arguments.
    // Replace it only with the owner attached by the worker host's async scope;
    // without an active owner scope, the parent gateway must fail closed.
    const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
    delete safeArgs.__piDeskWorkerSourcePath;
    const requestArgs = typeof sourcePath === "string"
      ? { ...safeArgs, __piDeskWorkerSourcePath: sourcePath }
      : safeArgs;
    return hostRequest(method, requestArgs);
  };
  const record = (type, value = {}) => {
    const action = boundedJson({ type, ...value }, "plugin action");
    if (hostRequest) void requestHost("host.action", action).catch((error) => {
      process.stderr.write("plugin-worker host action failed: " + String(error) + "\\n");
    });
    else actions.push(action);
  };
  const theme = {
    fg: (_color, value) => String(value ?? ""), bg: (_color, value) => String(value ?? ""),
    bold: (value) => String(value ?? ""), dim: (value) => String(value ?? ""),
    italic: (value) => String(value ?? ""), underline: (value) => String(value ?? ""),
    strikethrough: (value) => String(value ?? ""), inverse: (value) => String(value ?? ""),
  };
  const ui = {
    select: async (title, options, opts) => snapshot.hasUI === true && hostRequest
      ? requestHost("ui.select", { title, options, opts: opts ? { timeout: opts.timeout, blockedKind: opts.blockedKind } : undefined })
      : undefined,
    confirm: async (title, message, opts) => snapshot.hasUI === true && hostRequest
      ? requestHost("ui.confirm", { title, message, opts: opts ? { timeout: opts.timeout, blockedKind: opts.blockedKind } : undefined })
      : false,
    input: async (title, placeholder, opts) => snapshot.hasUI === true && hostRequest
      ? requestHost("ui.input", { title, placeholder, opts: opts ? { timeout: opts.timeout, blockedKind: opts.blockedKind } : undefined })
      : undefined,
    notify: (message, level = "info") => record("notify", { message: String(message), level }),
    onTerminalInput: () => () => {},
    setStatus: (key, value) => record("setStatus", { key: String(key), value: value == null ? null : String(value) }),
    setWorkingMessage: (message) => record("setWorkingMessage", { message: message ?? null }),
    setWorkingVisible: (visible) => record("setWorkingVisible", { visible: visible === true }),
    setWorkingIndicator: (options) => record("setWorkingIndicator", { options: options ?? null }),
    setHiddenThinkingLabel: (label) => record("setHiddenThinkingLabel", { label: label ?? null }),
    setWidget: (key, content, options) => {
      if (content === undefined || typeof content === "string" || (Array.isArray(content) && content.every((line) => typeof line === "string"))) {
        record("setWidget", { key: String(key), content: content ?? null, options: options ?? null });
      } else {
        record("notify", { message: "Function-backed widget components are not bridged into the isolated plugin worker.", level: "warning" });
      }
    },
    setFooter: () => {}, setHeader: () => {}, setTitle: (title) => record("setTitle", { title: String(title) }),
    custom: async (factory, options) => {
      if (snapshot.hasUI !== true || !hostRequest || !customUiHost) {
        record("notify", { message: "This plugin's custom interactive UI requires an interactive host UI.", level: "warning" });
        return undefined;
      }
      return customUiHost.open(factory, options, hostRequest, actionScope?.getStore()?.sourcePath, theme);
    },
    pasteToEditor: () => {}, setEditorText: () => {},
    getEditorText: () => "",
    editor: async (title, prefill) => snapshot.hasUI === true && hostRequest
      ? requestHost("ui.editor", { title, prefill })
      : undefined,
    addAutocompleteProvider: () => record("notify", { message: "Autocomplete-provider registration is not bridged into the isolated plugin worker.", level: "warning" }),
    setEditorComponent: (factory) => {
      if (typeof onEditorComponent === "function" && onEditorComponent(factory)) {
        record("registerAutocompleteProvider", { triggerCharacters: ["@"] });
      } else {
        record("notify", { message: "This plugin's custom editor component cannot be adapted by the isolated plugin worker.", level: "warning" });
      }
    },
    getEditorComponent: () => undefined,
    theme, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Theme changes are unavailable in the plugin worker" }),
    getToolsExpanded: () => false, setToolsExpanded: () => {},
  };
  const modelRegistry = Object.freeze({
    getAll: () => Array.isArray(snapshot.models) ? snapshot.models : [],
    getAvailable: () => Array.isArray(snapshot.availableModels) ? snapshot.availableModels : [],
    find: (provider, id) => (Array.isArray(snapshot.models) ? snapshot.models : [])
      .find((model) => model?.provider === provider && model?.id === id),
    getApiKeyAndHeaders: async (model) => {
      if (!hostRequest) return { ok: false, error: "model authentication is only available through the parent runtime" };
      return requestHost("model.hasAuth", { provider: model?.provider, id: model?.id });
    },
    streamSimple: (model, context, options = {}) => ({
      result: async () => {
        if (!hostRequest) throw new Error("model generation is unavailable outside a live parent session call");
        return requestHost("model.streamSimple", {
          provider: model?.provider, id: model?.id, context,
          options: { sessionId: options.sessionId, cacheRetention: options.cacheRetention, reasoning: options.reasoning },
        });
      },
    }),
    getProviderDisplayName: (provider) => String(provider),
  });
  return {
    ui, mode: "rpc", hasUI: snapshot.hasUI === true, cwd, sessionManager: Object.freeze({
      getCwd: () => cwd,
      getEntries: () => Array.isArray(snapshot.sessionEntries) ? snapshot.sessionEntries : [],
      getBranch: () => Array.isArray(snapshot.sessionBranch)
        ? snapshot.sessionBranch
        : Array.isArray(snapshot.sessionEntries) ? snapshot.sessionEntries : [],
      getLeafId: () => snapshot.leafId,
      getSessionId: () => snapshot.sessionId ?? "sandboxed-plugin-worker",
    }),
    modelRegistry, model: snapshot.model ?? undefined,
    scopedModels: Array.isArray(snapshot.scopedModels) ? snapshot.scopedModels : [],
    isIdle: () => snapshot.isIdle === true, isProjectTrusted: () => snapshot.projectTrusted ?? trustedFallback, signal,
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: true }),
    fork: async () => ({ cancelled: true }),
    navigateTree: async () => ({ cancelled: true }),
    switchSession: async () => ({ cancelled: true }),
    reload: async () => {},
    abort: () => {}, hasPendingMessages: () => false, shutdown: () => {},
    getContextUsage: () => undefined, compact: () => {}, getSystemPrompt: () => "",
    executeTool: async (name, args, options = {}) => {
      if (typeof executeToolBridge !== "function") throw new Error("nested tool execution is unavailable in the isolated plugin worker");
      return executeToolBridge(name, args, { signal: options.signal ?? signal, onUpdate: options.onUpdate, context: snapshot, cwd });
    },
    tools: Object.freeze(tools),
  };
}

export function createPluginWorkerHost(options = {}) {
  const sendWorkerEvent = typeof options.sendEvent === "function" ? options.sendEvent : null;
  const executeToolBridge = typeof options.executeTool === "function" ? options.executeTool : null;
  let currentActions = [];
  const actionScope = new AsyncLocalStorage();
  let workerState = null;
  let settingsSnapshot = {};
  let autocompleteProvider = null;
  const captureEditorComponent = (factory) => {
    if (typeof factory !== "function") return false;
    try {
      const fakeTui = { requestRender() {}, terminal: { rows: 24, columns: 80 } };
      const fakeTheme = { borderColor: (value) => value, selectList: {} };
      const fakeKeybindings = { matches: () => false };
      const editor = factory(fakeTui, fakeTheme, fakeKeybindings);
      if (!editor || typeof editor.setAutocompleteProvider !== "function") return false;
      const baseProvider = {
        triggerCharacters: ["@"],
        getSuggestions: async () => null,
        shouldTriggerFileCompletion: () => true,
        applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
          applyBaseAutocompleteCompletion(lines, cursorLine, cursorCol, item, prefix),
      };
      editor.setAutocompleteProvider(baseProvider);
      const provider = editor.autocompleteProvider;
      if (!provider || typeof provider.getSuggestions !== "function" || typeof provider.applyCompletion !== "function") return false;
      autocompleteProvider = provider;
      return true;
    } catch (error) {
      process.stderr.write("plugin-worker custom editor adapter failed: " + String(error) + "\\n");
      return false;
    }
  };
  const sendAction = (action) => {
    const scope = actionScope.getStore();
    if (scope?.hostRequest) {
      void Promise.resolve().then(() => scope.hostRequest("host.action", action)).catch((error) => {
        process.stderr.write("plugin-worker runtime action failed: " + String(error) + "\\n");
      });
      return;
    }
    (scope?.actions ?? currentActions).push(action);
  };
  let cwd = null;
  let extensions = [];
  let tools = new Map();
  let commands = new Map();
  let shortcuts = new Map();
  let initialized = false;
  let initializationKey = null;
  let initializationResult = null;
  let eventBus = null;
  let eventBusEvents = new Set();
  const eventBusSubscriptions = new Map();
  const hostOwnedSources = new Set();
  const hostOwnedSourceChannels = new Map();
  let hostRoutingEnabled = false;
  let initializationComplete = false;
  const recomputeHostOwnedSources = () => {
    hostOwnedSources.clear();
    for (const [sourcePath, channels] of hostOwnedSourceChannels) {
      if (channels.size === 0) continue;
      hostOwnedSources.add(sourcePath);
      try { hostOwnedSources.add(realpathSync(sourcePath)); } catch {}
    }
  };
  const isHostOwnedSource = (sourcePath) => typeof sourcePath === "string" && hostOwnedSources.has(sourcePath);
  const isHostOwnedExtension = (extension) => isHostOwnedSource(extensionEntryPath(extension)) || isHostOwnedSource(extension.resolvedPath);
  let eventBusErrors = [];
  let pendingEventTasks = new Set();
  let parentEventChannel = null;
  let parentEventDepth = 0;
  let localEventDepth = 0;
  const emitFromParent = (event, payload) => {
    if (!eventBus) return;
    const previousChannel = parentEventChannel;
    const previousDepth = parentEventDepth;
    parentEventChannel = event;
    parentEventDepth += 1;
    try { eventBus.emit(event, payload); }
    finally { parentEventChannel = previousChannel; parentEventDepth = previousDepth; }
  };
  let sessionShutdownEmitted = false;
  let projectTrusted = false;
  let registrationSignature = "";
  let registrationErrors = [];
  const customUIs = new Map();
  const customUiHost = {
    async open(factory, options, hostRequest, sourcePath, theme) {
      if (typeof factory !== "function" || typeof hostRequest !== "function") throw new Error("invalid custom UI factory or host bridge");
      const containsFunction = (value, seen = new Set()) => {
        if (typeof value === "function") return true;
        if (!value || typeof value !== "object" || seen.has(value)) return false;
        seen.add(value);
        return Object.values(value).some((item) => containsFunction(item, seen));
      };
      if (containsFunction(options)) throw new Error("custom UI callback options cannot cross the plugin worker boundary");
      const safeOptions = boundedJson(options ?? {}, "custom UI options");
      const uiId = "custom-" + randomUUID();
      const record = { component: null, sourcePath, done: false, result: undefined, notifyHost: null };
      customUIs.set(uiId, record);
      const notifyHost = (action) => {
        let frame;
        try { frame = boundedJson({ ...action, uiId }, "custom UI action"); }
        catch (error) {
          process.stderr.write("plugin-worker custom UI action failed: " + String(error) + "\n");
          return;
        }
        void Promise.resolve().then(() => hostRequest("host.action", frame)).catch((error) => {
          process.stderr.write("plugin-worker custom UI action failed: " + String(error) + "\n");
        });
      };
      record.notifyHost = notifyHost;
      const virtualTui = { requestRender: () => notifyHost({ type: "customUi.render" }) };
      const keybindings = {
        matches: () => { throw new Error("custom UI keybinding queries are not available across the plugin worker boundary"); },
      };
      const done = (result) => {
        if (record.done) return;
        record.done = true;
        record.result = result;
        try { record.component?.dispose?.(); } catch (error) { process.stderr.write("plugin-worker custom UI dispose failed: " + String(error) + "\n"); }
        customUIs.delete(uiId);
        notifyHost({ type: "customUi.done", result: result ?? null });
      };
      try {
        const component = await factory(virtualTui, theme, keybindings, done);
        if (!component || typeof component.render !== "function") throw new Error("custom UI factory did not return a renderable component");
        if (record.done) {
          try { component.dispose?.(); } catch {}
          customUIs.delete(uiId);
          return record.result;
        }
        record.component = component;
        return await hostRequest("host.action", { type: "customUi.open", uiId, options: safeOptions });
      } finally {
        const current = customUIs.get(uiId);
        if (current) {
          try { current.component?.dispose?.(); } catch {}
          customUIs.delete(uiId);
        }
      }
    },
    async call(uiId, args) {
      const record = customUIs.get(uiId);
      if (!record?.component) return { disposed: true };
      switch (args?.action) {
        case "render": {
          const width = Number.isFinite(args.width) ? Math.max(1, Math.min(10000, args.width)) : 80;
          const lines = await record.component.render(width);
          return { lines: Array.isArray(lines) ? lines.map(String) : [] };
        }
        case "input":
          await record.component.handleInput?.(String(args.data ?? ""));
          return { done: record.done, result: record.result ?? null };
        case "invalidate":
          record.component.invalidate?.();
          return { ok: true };
        case "dispose":
          try { record.component.dispose?.(); } catch {}
          customUIs.delete(uiId);
          return { disposed: true };
        default:
          throw new Error("unknown custom UI operation");
      }
    },
    disposeAll() {
      for (const [uiId, record] of customUIs) {
        record.done = true;
        record.result = "disposed";
        try { record.component?.dispose?.(); } catch {}
        customUIs.delete(uiId);
        record.notifyHost?.({ type: "customUi.done", result: "disposed" });
      }
    },
  };

  // Some extensions register tools after loadExtensions() resolves, once an
  // asynchronous service or MCP bridge starts from a lifecycle hook.
  const refreshRegistrations = () => {
    registrationErrors = [];
    const nextTools = new Map();
    const nextCommands = new Map();
    const nextShortcuts = new Map();
    const recordError = (extension, error) => registrationErrors.push({
      path: extensionEntryPath(extension), error,
    });
    for (const extension of extensions) {
      for (const [name, registered] of extension.tools ?? []) {
        const definition = toolDefinition(registered);
        if (!definition || typeof definition.execute !== "function") {
          recordError(extension, "invalid tool registration: " + name);
          continue;
        }
        if (nextTools.has(name)) {
          recordError(extension, "duplicate tool name: " + name);
          continue;
        }
        nextTools.set(name, { registered, extension });
      }
      for (const [name, registered] of extension.commands ?? []) {
        if (nextCommands.has(name)) {
          recordError(extension, "duplicate command name: " + name);
          continue;
        }
        nextCommands.set(name, { registered, extension });
      }
      for (const [key, registered] of extension.shortcuts ?? []) {
        if (nextShortcuts.has(key)) {
          recordError(extension, "duplicate shortcut key: " + key);
          continue;
        }
        nextShortcuts.set(key, { registered, extension });
      }
    }
    tools = nextTools;
    commands = nextCommands;
    shortcuts = nextShortcuts;
    return boundedJson({
      tools: [...tools.entries()].map(([registeredName, { registered, extension }]) => {
        const d = toolDefinition(registered);
        if (!d || typeof d.execute !== "function") {
          throw new Error("sandboxed extension registered an invalid tool: " + registeredName);
        }
        return boundedJson({
          name: d.name,
          label: d.label ?? d.name,
          description: d.description ?? "",
          parameters: d.parameters ?? { type: "object", properties: {} },
          promptSnippet: d.promptSnippet,
          promptGuidelines: d.promptGuidelines,
          exposure: d.exposure,
          namespace: d.namespace,
          annotations: d.annotations,
          defaultActive: d.defaultActive,
          loadMode: d.loadMode,
          hostOwned: hostOwnedSources.has(extensionEntryPath(extension)) || hostOwnedSources.has(extension.resolvedPath),
          sourceInfo: { ...(registered?.sourceInfo ?? d.sourceInfo ?? extension.sourceInfo ?? {}), ...(extensionEntryPath(extension) ? { path: extensionEntryPath(extension) } : {}) },
        }, "plugin tool metadata");
      }),
      commands: [...commands.entries()].map(([name, entry]) => ({
        name, description: typeof entry.registered.description === "string" ? entry.registered.description : "",
        hostOwned: hostOwnedSources.has(extensionEntryPath(entry.extension)) || hostOwnedSources.has(entry.extension.resolvedPath),
        sourceInfo: { ...(entry.extension.sourceInfo ?? {}), path: extensionEntryPath(entry.extension) },
      })),
      shortcuts: [...shortcuts.entries()].map(([key, entry]) => ({
        key, description: typeof entry.registered.description === "string" ? entry.registered.description : "",
        hostOwned: hostOwnedSources.has(extensionEntryPath(entry.extension)) || hostOwnedSources.has(entry.extension.resolvedPath),
        sourceInfo: { ...(entry.extension.sourceInfo ?? {}), path: extensionEntryPath(entry.extension) },
      })),
    }, "plugin registration metadata");
  };

  return {
    async initialize({ paths, cwd: requestedCwd, allowedRoots, projectTrusted: requestedProjectTrusted, activeTools = [], toolNames = [], commandNames = [], settings = {}, hostRouting = false }) {
      hostRoutingEnabled = hostRouting === true;
      const requestedKey = JSON.stringify([requestedCwd, paths, allowedRoots, requestedProjectTrusted === true, hostRoutingEnabled]);
      if (initialized) {
        if (requestedKey !== initializationKey) throw new Error("plugin worker cannot change its extension set during a session");
        return initializationResult;
      }
      if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
        throw new Error("plugin worker requires explicit approved roots");
      }
      try {
      cwd = realpathSync(requestedCwd);
      if (!statSync(cwd).isDirectory()) throw new Error("plugin worker cwd must be a directory");
      const canonicalRoots = allowedRoots.map((root) => realpathSync(root));
      if (!canonicalRoots.some((root) => inside(root, cwd))) {
        throw new Error("plugin worker cwd is outside the session approved roots");
      }
      projectTrusted = requestedProjectTrusted === true;
      const approved = resolveAllowedPaths(paths, allowedRoots);
      // Keep the caller-visible spelling for metadata while retaining the
      // canonical path for loading and security checks. On macOS, realpathSync
      // commonly changes /var/... paths to /private/var/..., which must not
      // make sourceInfo.path differ from the extension path supplied by the host.
      const requestedPathByCanonical = new Map();
      for (const requestedPath of paths) {
        const canonicalPath = realpathSync(requestedPath);
        if (!requestedPathByCanonical.has(canonicalPath)) {
          requestedPathByCanonical.set(canonicalPath, requestedPath);
        }
      }
      const { createEventBus } = await import("@earendil-works/pi-coding-agent");
      const sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
      const loaderPath = join(dirname(sdkEntry), "core", "extensions", "loader.js");
      const { createExtensionRuntime, loadExtensions } = await import(pathToFileURL(loaderPath).href);
      eventBus = createEventBus();
      const emitLocally = eventBus.emit.bind(eventBus);
      eventBus.emit = (channel, payload) => {
        const isParentReplay = parentEventDepth > 0 && parentEventChannel === channel && localEventDepth === 0;
        const sourcePath = actionScope.getStore()?.sourcePath;
        const channelOwners = eventBusSubscriptions.get(channel) ?? new Map();
        const suppressHostOwned = hostRoutingEnabled && (
          (typeof sourcePath === "string" && hostOwnedSources.has(sourcePath))
          || (isHostApiChannel(channel) && [...channelOwners.keys()].some((owner) => hostOwnedSources.has(owner)))
        );
        if (sendWorkerEvent && !isParentReplay && !suppressHostOwned) {
          try {
            sendWorkerEvent(boundedJson({ event: channel, payload }, "plugin event"));
          } catch (error) {
            process.stderr.write("plugin-worker event forwarding failed: " + String(error) + "\n");
          }
        }
        localEventDepth += 1;
        try { emitLocally(channel, payload); }
        finally { localEventDepth -= 1; }
      };
      eventBusEvents = new Set();
      pendingEventTasks = new Set();
      const subscribeEvent = eventBus.on.bind(eventBus);
      eventBus.on = (channel, handler) => {
        eventBusEvents.add(channel);
        const sourcePath = actionScope.getStore()?.sourcePath;
        // Host API protocol channels identify host-owned operations regardless
        // of when the plugin subscribes. Async/lifecycle subscriptions happen
        // after initialization just as legitimately as module-load subscriptions.
        const hostOwned = hostRoutingEnabled && typeof sourcePath === "string" && (
          hostOwnedSources.has(sourcePath) || isHostApiChannel(channel)
        );
        if (typeof sourcePath === "string") {
          let sources = eventBusSubscriptions.get(channel);
          if (!sources) {
            sources = new Map();
            eventBusSubscriptions.set(channel, sources);
          }
          sources.set(sourcePath, (sources.get(sourcePath) ?? 0) + 1);
          if (hostOwned) {
            let ownedChannels = hostOwnedSourceChannels.get(sourcePath);
            if (!ownedChannels) {
              ownedChannels = new Map();
              hostOwnedSourceChannels.set(sourcePath, ownedChannels);
            }
            ownedChannels.set(channel, (ownedChannels.get(channel) ?? 0) + 1);
            hostOwnedSources.add(sourcePath);
            try { hostOwnedSources.add(realpathSync(sourcePath)); } catch {}
          }
        }
        const unsubscribe = subscribeEvent(channel, async (data) => {
          if (hostRoutingEnabled && isHostOwnedSource(sourcePath) && channel !== "session_shutdown") return;
          const task = Promise.resolve().then(() => handler(data)).catch((error) => {
            eventBusErrors.push({ event: channel, error: error instanceof Error ? error.message : String(error) });
            process.stderr.write("plugin-worker event-bus handler failed: " + String(error) + "\\n");
          });
          pendingEventTasks.add(task);
          try { await task; } finally { pendingEventTasks.delete(task); }
        });
        let active = true;
        const notifySubscription = (removed) => {
          // Initial registrations are returned as one authoritative snapshot
          // by plugins.init. Streaming deltas before that snapshot is consumed can
          // double-count listeners or leave a partially seeded parent registry.
          if (!initializationComplete || !sendWorkerEvent || typeof sourcePath !== "string") return;
          try {
            sendWorkerEvent(boundedJson({
              event: PLUGIN_SUBSCRIPTION_EVENT,
              payload: { schema_version: PLUGIN_SUBSCRIPTION_SCHEMA, channel, sourcePath, hostOwned, removed },
            }, "plugin subscription"));
          } catch (error) {
            process.stderr.write("plugin-worker subscription forwarding failed: " + String(error) + "\n");
          }
        };
        notifySubscription(false);
        return () => {
          if (!active) return;
          active = false;
          unsubscribe();
          if (typeof sourcePath === "string") {
            const sources = eventBusSubscriptions.get(channel);
            const sourceCount = sources?.get(sourcePath) ?? 0;
            if (sourceCount <= 1) sources?.delete(sourcePath);
            else sources.set(sourcePath, sourceCount - 1);
            if (!sources || sources.size === 0) {
              eventBusSubscriptions.delete(channel);
              eventBusEvents.delete(channel);
            }
            if (hostOwned) {
              const ownedChannels = hostOwnedSourceChannels.get(sourcePath);
              const ownedCount = ownedChannels?.get(channel) ?? 0;
              if (ownedCount <= 1) ownedChannels?.delete(channel);
              else ownedChannels.set(channel, ownedCount - 1);
              if (!ownedChannels || ownedChannels.size === 0) hostOwnedSourceChannels.delete(sourcePath);
              recomputeHostOwnedSources();
            }
          }
          notifySubscription(true);
        };
      };
      const runtime = createExtensionRuntime();
      const actions = [];
      currentActions = actions;
      const state = {
        activeTools: Array.isArray(activeTools) ? [...activeTools] : [],
        toolNames: Array.isArray(toolNames) ? [...toolNames] : [],
        commandNames: Array.isArray(commandNames) ? [...commandNames] : [],
        sessionName: undefined,
      };
      settingsSnapshot = boundedJson(
        settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {},
        "plugin worker settings",
      );
      workerState = state;
      Object.assign(runtime, createWorkerRuntime(state, sendAction, () => settingsSnapshot));
      // Load only the host-resolved paths. Do not use discovery here: it would
      // auto-import user extensions whose explicit setting opts out of sandboxing.
      const loadedExtensions = [];
      const loadErrors = [];
      for (const resolvedPath of approved) {
        try {
          // Load each entry independently. A broken plugin must not discard the
          // successful session-side instances of every other plugin.
          const loaded = await actionScope.run({ actions, hostRequest: null, sourcePath: resolvedPath }, () =>
            loadExtensions([resolvedPath], cwd, eventBus, runtime));
          if (loaded.errors.length) loadErrors.push(...loaded.errors);
          if (loaded.extensions.length === 1) {
            loadedExtensions.push({ extension: loaded.extensions[0], resolvedPath });
          } else if (loaded.extensions.length !== 1 && loaded.errors.length === 0) {
            loadErrors.push({ path: resolvedPath, error: "extension loader returned no usable extension" });
          }
        } catch (error) {
          loadErrors.push({ path: resolvedPath, error: error instanceof Error ? error.message : String(error) });
        }
      }
      for (const error of loadErrors) {
        process.stderr.write("plugin-worker extension load failed (" + error.path + "): " + String(error.error) + "\n");
      }
      // Bind the canonical approved path ourselves instead of relying on SDK
      // sourceInfo fields, whose shape differs between SDK builds.
      extensions = loadedExtensions.map(({ extension, resolvedPath }) => {
        const sourcePath = requestedPathByCanonical.get(resolvedPath) ?? resolvedPath;
        return {
          ...extension,
          path: sourcePath,
          resolvedPath,
          sourceInfo: { ...(extension.sourceInfo ?? {}), path: sourcePath },
        };
      });
      // Provider registrations are owned by the host-side instance of each
      // plugin. The session copy still loads its tools and lifecycle handlers,
      // but its duplicate provider registrations are intentionally not published:
      // the session shares the parent's ModelRuntime and must not register a
      // second provider implementation or make worker startup fail.
      const registrations = refreshRegistrations();
      registrationSignature = JSON.stringify(registrations);
      initialized = true;
      initializationKey = requestedKey;
      initializationResult = boundedJson({
        ...registrations,
        busEvents: [...eventBusEvents],
        events: [...new Set([
          ...eventBusEvents,
          ...extensions.flatMap((extension) => [...extension.handlers.keys()]),
        ])],
        activeTools: state.activeTools,
        // Exact per-source counts form the initial ownership snapshot. Runtime
        // subscription changes are sent as deltas only after this snapshot exists.
        subscriptions: [...eventBusSubscriptions.entries()].flatMap(([channel, sources]) =>
          [...sources.entries()].map(([sourcePath, totalCount]) => {
            const hostOwnedCount = hostOwnedSourceChannels.get(sourcePath)?.get(channel) ?? 0;
            return {
              channel,
              sourcePath,
              hostOwnedCount,
              workerCount: Math.max(0, totalCount - hostOwnedCount),
            };
          }),
        ),
        errors: [...loadErrors, ...registrationErrors],
        extensions: extensions.map((extension) => {
          const sourcePaths = [extensionEntryPath(extension), extension.resolvedPath].filter((value) => typeof value === "string");
          const busEvents = [...eventBusSubscriptions.entries()]
            .filter(([, sources]) => sourcePaths.some((path) => sources.has(path)))
            .map(([channel]) => channel);
          return {
            path: extensionEntryPath(extension),
            sourceInfo: extension.sourceInfo,
            hostOwned: sourcePaths.some((path) => hostOwnedSources.has(path)),
            busEvents,
            events: [...new Set([...extension.handlers.keys(), ...busEvents])],
          };
        }),
      }, "plugin initialization metadata");
      initializationComplete = true;
      return initializationResult;
      } catch (error) {
        // Initialization is transactional: a failed extension load must not leave
        // partially registered handlers, timers, or resources in a reusable worker.
        try { await this.shutdown(); } catch {}
        throw error;
      }
    },

    async call({ tool, args, id, toolCallId, context, kind = "tool" }, signal, onUpdate, hostRequest) {
      if (!initialized) throw new Error("plugin worker has not been initialized");
      const actions = [];
      const initialEntry = kind === "tool" ? tools.get(tool)
        : kind === "command" ? commands.get(tool)
          : kind === "shortcut" ? shortcuts.get(tool)
            : undefined;
      const initialSourcePath = kind === "customUi" ? customUIs.get(tool)?.sourcePath : initialEntry ? extensionEntryPath(initialEntry.extension) : undefined;
      return actionScope.run({ actions, hostRequest: hostRequest ?? null, sourcePath: initialSourcePath }, async () => {
      if (Array.isArray(context?.activeTools)) workerState.activeTools = context.activeTools.filter((name) => typeof name === "string");
      if (Array.isArray(context?.allTools)) workerState.toolNames = context.allTools.filter((name) => typeof name === "string");
      if (Array.isArray(context?.commandNames)) workerState.commandNames = context.commandNames.filter((name) => typeof name === "string");
      const invokeNested = async (name, nestedArgs, nestedOptions = {}, depth = 0) => {
        if (depth >= 8) throw new Error("plugin nested tool-call depth limit exceeded");
        const nested = tools.get(name);
        if (nested) {
          const currentScope = actionScope.getStore();
          const nestedSourcePath = extensionEntryPath(nested.extension);
          // A trusted extension must not lend its runtime API authority to a
          // different extension through ctx.executeTool(). Keep ordinary host
          // UI requests available, but block the privileged runtime API bridge
          // when the nested tool belongs to another extension.
          const nestedHostRequest = hostRequest && currentScope?.sourcePath !== nestedSourcePath
            ? async (method, requestArgs) => {
                if (method === "runtime.api.call") {
                  throw new Error("nested worker tools cannot borrow another extension's runtime API authorization");
                }
                return hostRequest(method, requestArgs);
              }
            : hostRequest;
          const nestedContext = makeContext(cwd, nestedOptions.signal ?? signal, context, actions,
            (nextName, nextArgs, nextOptions) => invokeNested(nextName, nextArgs, nextOptions, depth + 1),
            projectTrusted, [...tools.keys()].map((toolName) => ({ name: toolName })), nestedHostRequest, captureEditorComponent, actionScope, customUiHost);
          const nestedDefinition = toolDefinition(nested.registered);
          if (!nestedDefinition || typeof nestedDefinition.execute !== "function") {
            throw new Error("sandboxed nested tool has no executable definition: " + name);
          }
          return actionScope.run({
            actions,
            hostRequest: nestedHostRequest ?? null,
            sourcePath: nestedSourcePath,
          }, () => nestedDefinition.execute(
            "plugin-nested:" + randomUUID(),
            nestedArgs ?? {},
            nestedOptions.signal ?? signal,
            nestedOptions.onUpdate,
            nestedContext,
          ));
        }
        if (!executeToolBridge) throw new Error("nested tool is not registered inside this worker: " + name);
        return executeToolBridge(name, nestedArgs ?? {}, { ...nestedOptions, signal: nestedOptions.signal ?? signal, context });
      };
      const toolContext = makeContext(cwd, signal, context, actions, invokeNested, projectTrusted,
        [...tools.keys()].map((name) => ({ name })), hostRequest, captureEditorComponent, actionScope, customUiHost);
      if (kind === "customUi") {
        const result = await customUiHost.call(tool, args);
        return boundedJson({ __piDeskPluginWorkerEnvelope: 1, result: result ?? null, actions }, "plugin custom UI result");
      }
      if (kind === "autocomplete") {
        if (!autocompleteProvider) throw new Error("sandboxed autocomplete provider is not initialized");
        let result;
        if (args.method === "getSuggestions") {
          result = await autocompleteProvider.getSuggestions(args.lines ?? [], args.cursorLine ?? 0, args.cursorCol ?? 0, { signal });
        } else if (args.method === "applyCompletion") {
          result = autocompleteProvider.applyCompletion(args.lines ?? [], args.cursorLine ?? 0, args.cursorCol ?? 0, args.item ?? {}, String(args.prefix ?? ""));
        } else {
          throw new Error("unknown sandboxed autocomplete operation: " + String(args.method));
        }
        return boundedJson({ __piDeskPluginWorkerEnvelope: 1, result: result ?? null, actions }, "plugin autocomplete result");
      }
      if (kind === "command") {
        const entry = commands.get(tool);
        if (!entry) throw new Error("unknown sandboxed plugin command: " + tool);
        await entry.registered.handler(String(args.args ?? ""), toolContext);
        return boundedJson({ __piDeskPluginWorkerEnvelope: 1, result: { completed: true }, actions }, "plugin command result");
      }
      if (kind === "shortcut") {
        const entry = shortcuts.get(tool);
        if (!entry) throw new Error("unknown sandboxed plugin shortcut: " + tool);
        await entry.registered.handler(toolContext);
        return boundedJson({ __piDeskPluginWorkerEnvelope: 1, result: { completed: true }, actions }, "plugin shortcut result");
      }
      const entry = tools.get(tool);
      if (!entry) throw new Error("unknown sandboxed plugin tool: " + tool);
      const definition = toolDefinition(entry.registered);
      if (!definition || typeof definition.execute !== "function") {
        throw new Error("sandboxed plugin tool has no executable definition: " + tool);
      }
      const result = await definition.execute(toolCallId ?? id, args, signal, onUpdate, toolContext);
      return boundedJson({ __piDeskPluginWorkerEnvelope: 1, result: result ?? null, actions }, "plugin tool result");
      });
    },

    async emit({ event, payload, context: snapshot }, signal, hostRequest) {
      if (!initialized) return [];
      const actions = [];
      return actionScope.run({ actions, hostRequest: hostRequest ?? null }, async () => {
      if (Array.isArray(snapshot?.activeTools)) workerState.activeTools = snapshot.activeTools.filter((name) => typeof name === "string");
      if (Array.isArray(snapshot?.allTools)) workerState.toolNames = snapshot.allTools.filter((name) => typeof name === "string");
      if (Array.isArray(snapshot?.commandNames)) workerState.commandNames = snapshot.commandNames.filter((name) => typeof name === "string");
      const context = makeContext(cwd, signal, snapshot, actions, executeToolBridge, projectTrusted,
        [...tools.keys()].map((name) => ({ name })), hostRequest, captureEditorComponent, actionScope, customUiHost);
      const results = [];
      const eventErrors = [];
      if (event === "session_shutdown") sessionShutdownEmitted = true;
      if (event === "project_trust" && typeof payload?.trusted === "boolean") projectTrusted = payload.trusted;
      eventBusErrors = [];
      emitFromParent(event, payload);
      if (pendingEventTasks.size) await Promise.all([...pendingEventTasks]);
      eventErrors.push(...eventBusErrors);
      for (const extension of extensions) {
        if (hostRoutingEnabled && event !== "session_shutdown" && isHostOwnedExtension(extension)) continue;
        const handlers = extension.handlers.get(event) ?? [];
        for (const handler of handlers) {
          try {
            const result = await actionScope.run({
              actions,
              hostRequest: hostRequest ?? null,
              sourcePath: extensionEntryPath(extension),
            }, () => handler(payload, context));
            if (result !== undefined) results.push(boundedJson(result, "plugin event result"));
          } catch (error) {
            eventErrors.push({ event, path: extensionEntryPath(extension), error: error instanceof Error ? error.message : String(error) });
            process.stderr.write("plugin-worker extension event failed (" + event + "): " + String(error) + "\\n");
          }
        }
      }
      // An awaited lifecycle hook may register MCP-backed tools. Publish the
      // updated registry only when it changes, avoiding repeated schema payloads.
      const registrations = refreshRegistrations();
      const nextRegistrationSignature = JSON.stringify(registrations);
      const registrationsChanged = nextRegistrationSignature !== registrationSignature;
      if (registrationsChanged) registrationSignature = nextRegistrationSignature;
      return boundedJson({
        __piDeskPluginWorkerEnvelope: 1, result: results, actions,
        ...(registrationsChanged ? { registrations } : {}),
        ...((eventErrors.length > 0 || registrationErrors.length > 0) ? { errors: [...eventErrors, ...registrationErrors] } : {}),
      }, "plugin event results");
      });
    },

    async emitBus({ event, payload, context: snapshot }, signal, hostRequest) {
      if (!initialized || !eventBus) return { __piDeskPluginWorkerEnvelope: 1, result: [], actions: [] };
      const actions = [];
      return actionScope.run({ actions, hostRequest: hostRequest ?? null }, async () => {
        if (Array.isArray(snapshot?.activeTools)) workerState.activeTools = snapshot.activeTools.filter((name) => typeof name === "string");
        if (Array.isArray(snapshot?.allTools)) workerState.toolNames = snapshot.allTools.filter((name) => typeof name === "string");
        if (Array.isArray(snapshot?.commandNames)) workerState.commandNames = snapshot.commandNames.filter((name) => typeof name === "string");
        eventBusErrors = [];
        emitFromParent(event, payload);
        if (pendingEventTasks.size) await Promise.all([...pendingEventTasks]);
        return boundedJson({
          __piDeskPluginWorkerEnvelope: 1, result: [], actions,
          ...(eventBusErrors.length > 0 ? { errors: [...eventBusErrors] } : {}),
        }, "plugin bus results");
      });
    },

    async setSettings(settings) {
      // The parent reads the merged settings through an action method the SDK
      // forbids during extension loading, so plugins.init seeds a fallback and the
      // proxy pushes the real snapshot on the first worker use after bind. The
      // snapshot stays live: getSettings reads it through settingsOf().
      settingsSnapshot = boundedJson(
        settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {},
        "plugin worker settings",
      );
    },

    async shutdown() {
      if (!initialized && !eventBus && extensions.length === 0) return;
      if (!sessionShutdownEmitted) {
        emitFromParent("session_shutdown", { reason: "shutdown" });
        if (pendingEventTasks.size) await Promise.all([...pendingEventTasks]);
        const context = makeContext(cwd);
        for (const extension of [...extensions].reverse()) {
          for (const handler of extension.handlers.get("session_shutdown") ?? []) {
            try { await handler({ reason: "shutdown" }, context); } catch {}
          }
        }
      }
      customUiHost.disposeAll();
      initialized = false;
      initializationComplete = false;
      extensions = [];
      tools.clear();
      commands.clear();
      shortcuts.clear();
      autocompleteProvider = null;
      eventBus?.clear();
      eventBus = null;
      eventBusEvents.clear();
      eventBusSubscriptions.clear();
      hostOwnedSources.clear();
      hostOwnedSourceChannels.clear();
      pendingEventTasks.clear();
      initializationKey = null;
      initializationResult = null;
      registrationSignature = "";
      registrationErrors = [];
      projectTrusted = false;
      sessionShutdownEmitted = false;
    },
  };
}
