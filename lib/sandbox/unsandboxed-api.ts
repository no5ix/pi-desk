import { randomUUID } from "node:crypto";
import { getTrustedSessionSpawnExecutionMode, getTrustedSessionSpawnSessionId, withTrustedSessionSpawnScope } from "./session-spawn-context.ts";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { logicalPluginExtensionIdentity } from "./plugin-identity.ts";
import { Type, type TSchema } from "typebox";
import { getCurrentSystemMessage, type TextContent } from "@earendil-works/pi-ai";
import { SANDBOX_FIRST_EXECUTION_GUIDANCE } from "./execution-guidance.ts";
import { Value } from "typebox/value";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InlineExtension,
  LoadExtensionsResult,
  ToolDefinition,
  AgentToolResult,
  ExtensionToolContext,
  RegisteredTool as SdkRegisteredTool,
} from "@earendil-works/pi-coding-agent";

const TOOL_NAME = "run_unsandboxed";
const EXECUTION_POLICY_SECTION = "pi_desk_execution_policy";

function withSandboxFirstExecutionSection<T extends string | null>(sections: Record<string, T>): Record<string, T> {
  const namesProjectContext = (value: T): boolean =>
    typeof value === "string" && value.includes("<project_instructions");
  const projectIndex = Object.entries(sections).findIndex(([name, value]) =>
    name !== EXECUTION_POLICY_SECTION
    && (name === "project_context" || name === "project_instructions" || namesProjectContext(value)),
  );
  const policyIndex = Object.keys(sections).indexOf(EXECUTION_POLICY_SECTION);
  if (sections[EXECUTION_POLICY_SECTION] === SANDBOX_FIRST_EXECUTION_GUIDANCE
    && (projectIndex < 0 || policyIndex < projectIndex)) {
    return sections;
  }

  const entries = Object.entries(sections).filter(([name]) => name !== EXECUTION_POLICY_SECTION);
  const insertionIndex = entries.findIndex(([name, value]) =>
    name === "project_context" || name === "project_instructions"
    || namesProjectContext(value),
  );
  entries.splice(
    insertionIndex < 0 ? entries.length : insertionIndex,
    0,
    [EXECUTION_POLICY_SECTION, SANDBOX_FIRST_EXECUTION_GUIDANCE] as [string, T],
  );
  return Object.fromEntries(entries) as Record<string, T>;
}
function systemMessageContentIncludes(content: string | TextContent[] | undefined, needle: string): boolean {
  if (content === undefined) return false;
  return typeof content === "string"
    ? content.includes(needle)
    : content.some((block) => block.text.includes(needle));
}

const MAX_BATCH_SIZE = 16;
const SESSION_EXECUTION_TOOL_NAMES = new Set([
  "read", "write", "edit", "grep", "find", "ls", "bash",
]);
const WORKER_EXECUTION_MARKER = "__piDeskExecutionLocation";
const PLATFORM_API_OWNER_PREFIX = "pi-desk-platform:";

type DynamicMetadata = {
  prepareArguments?: (args: Record<string, unknown>) => unknown;
  [key: string]: unknown;
};

type RegisteredToolLike = ToolDefinition | { definition: ToolDefinition };
type DynamicExtension = LoadExtensionsResult["extensions"][number] & {
  factory?: (pi: ExtensionAPI) => unknown;
  name?: string;
};
type DynamicPi = {
  [API_REGISTRY_BRIDGE]?: UnsandboxedApiRegistry;
  getActiveTools?: () => string[];
  on?: ExtensionAPI["on"];
};

function metadataOf(value: unknown): DynamicMetadata {
  return (typeof value === "object" && value !== null) || typeof value === "function"
    ? value as DynamicMetadata
    : {};
}


function canonicalExtensionPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolvePath(value);
  }
}

export function runtimePluginOwnerForPath(path: string): string {
  const canonical = canonicalExtensionPath(path);
  return "pi-runtime-plugin:" + (logicalPluginExtensionIdentity(canonical) ?? canonical);
}

export type UnsandboxedApiRegistry = {
  /** Atomically replace all APIs owned by one session component. */
  registerOwner(owner: string, definitions: ToolDefinition[]): () => void;
  /** Remove every API owned by a component that is being unloaded. */
  unregisterOwner(owner: string): void;
  /** Remove stale owners in a namespace after a ResourceLoader extension reload. */
  retainOwnersWithPrefix(prefix: string, retainedOwners: string[]): void;
  /** Snapshot the APIs currently registered in this session. */
  snapshot(): ToolDefinition[];
  /** Invoke an API through its owning component without exposing it as an agent tool. */
  invokeOwned(owner: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Invoke a public host plugin tool with the real parent tool context. */
  invokePublicOwned(
    owner: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
    onUpdate: ((partial: unknown) => void) | undefined,
    activeTools?: readonly string[],
  ): Promise<unknown>;
  /** Opaque in-memory credential for trusted worker-to-parent API result delivery. */
  getBridgeToken(): string;
  /** Separate in-memory credential for explicitly authorized owner-internal APIs. */
  getInternalApiToken(): string;
  /** The one registered gateway definition used by worker-to-runtime API calls. */
  setGateway(definition: ToolDefinition): void;
  getGateway(): ToolDefinition | undefined;
  /** Release all registrations when the owning AgentSession shuts down. */
  dispose(): void;
  /** True once the owning session shut down and this registry is closed. */
  isDisposed(): boolean;
};

export function createUnsandboxedApiRegistry(
  bridgeToken = randomUUID(),
  internalApiToken = randomUUID(),
  onDispose?: () => void,
): UnsandboxedApiRegistry {
  const owners = new Map<string, Map<string, ToolDefinition>>();
  let disposed = false;
  let activeBridgeToken: string = bridgeToken;
  let activeInternalApiToken: string = internalApiToken;
  let gatewayDefinition: ToolDefinition | undefined;
  return {
    registerOwner(owner, definitions) {
      if (disposed) throw new Error("unsandboxed API registry is disposed");
      if (!owner || typeof owner !== "string") throw new Error("unsandboxed API owner must be a non-empty string");
      if (!Array.isArray(definitions)) throw new Error("unsandboxed API definitions must be an array");
      const next = new Map<string, ToolDefinition>();
      for (const definition of definitions) {
        if (!definition || typeof definition.name !== "string" || !definition.name
          || typeof definition.execute !== "function") {
          throw new Error("unsandboxed API registration requires a name and execute handler");
        }
        if (next.has(definition.name)) throw new Error(`duplicate unsandboxed API name for owner ${owner}: ${definition.name}`);
        next.set(definition.name, definition);
      }
      for (const [otherOwner, entries] of owners) {
        if (otherOwner === owner) continue;
        const pluginCanOverridePlatform = owner.startsWith("pi-runtime-plugin:")
          && otherOwner.startsWith(PLATFORM_API_OWNER_PREFIX);
        const platformCanDeferToPlugin = owner.startsWith(PLATFORM_API_OWNER_PREFIX)
          && otherOwner.startsWith("pi-runtime-plugin:");
        if (pluginCanOverridePlatform || platformCanDeferToPlugin) continue;
        for (const name of next.keys()) {
          if (entries.has(name)) throw new Error(`unsandboxed API name collision between owners ${otherOwner} and ${owner}: ${name}`);
        }
      }
      if (next.size === 0) owners.delete(owner);
      else owners.set(owner, next);
      // The returned lease removes only this exact registration. A stale disposer
      // from an older activation cannot unregister a newer replacement.
      return () => {
        if (owners.get(owner) === next) owners.delete(owner);
      };
    },
    unregisterOwner(owner) {
      owners.delete(owner);
    },
    retainOwnersWithPrefix(prefix, retainedOwners) {
      if (disposed) throw new Error("unsandboxed API registry is disposed");
      if (typeof prefix !== "string" || prefix.length === 0 || !Array.isArray(retainedOwners)) {
        throw new Error("unsandboxed API owner reconciliation requires a prefix and owner list");
      }
      const retained = new Set(retainedOwners);
      for (const owner of owners.keys()) {
        if (owner.startsWith(prefix) && !retained.has(owner)) owners.delete(owner);
      }
    },
    snapshot() {
      const selected = new Map<string, { owner: string; definition: ToolDefinition }>();
      for (const [owner, entries] of owners) {
        for (const [name, definition] of entries) {
          const previous = selected.get(name);
          if (previous && previous.owner.startsWith("pi-runtime-plugin:")
            && owner.startsWith(PLATFORM_API_OWNER_PREFIX)) continue;
          if (previous && owner.startsWith("pi-runtime-plugin:")
            && previous.owner.startsWith(PLATFORM_API_OWNER_PREFIX)) {
            selected.set(name, { owner, definition });
            continue;
          }
          if (previous) throw new Error(`duplicate active unsandboxed API: ${name}`);
          selected.set(name, { owner, definition });
        }
      }
      return [...selected.values()].map((item) => item.definition);
    },
    async invokeOwned(owner, name, args, signal) {
      if (disposed) throw new Error("unsandboxed API registry is disposed");
      const definition = owners.get(owner)?.get(name);
      if (!definition) throw new Error(`API ${name} is not registered by owner ${owner}`);
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("internal API arguments must be an object");
      }
      let preparedArgs = args;
      const prepareArguments = metadataOf(definition).prepareArguments;
      if (typeof prepareArguments === "function") {
        const prepared = prepareArguments(args);
        if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) {
          throw new Error("internal API prepareArguments must return an argument object");
        }
        preparedArgs = prepared as Record<string, unknown>;
      }
      if (!definition.parameters || !Value.Check(definition.parameters as TSchema, preparedArgs)) {
        throw new Error(`internal API arguments do not match the registered schema: ${name}`);
      }
      if (signal?.aborted) throw new Error("internal API invocation was cancelled");
      // An internal invocation is not an agent tool call: there is no tool-call
      // surface, so there is no update callback and no ExtensionToolContext to
      // supply. pi 1.11 types ToolDefinition.execute with a required ctx for
      // model-issued calls, so the internal shape (onUpdate/ctx always undefined)
      // is asserted here. Internal handlers use the stable
      // (toolCallId, params, signal) contract; the run_unsandboxed gateway
      // passes the real context to model-issued tools.
      const executeInternal = definition.execute as unknown as (
        toolCallId: string,
        args: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: undefined,
        ctx: undefined,
      ) => Promise<unknown>;
      return executeInternal(`internal:${owner}:${randomUUID()}`, preparedArgs, signal, undefined, undefined);
    },
    async invokePublicOwned(owner, name, args, signal, ctx, onUpdate, activeTools) {
      if (disposed) throw new Error("unsandboxed API registry is disposed");
      const definition = owners.get(owner)?.get(name);
      if (!definition) throw new Error("API " + name + " is not registered by owner " + owner);
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("internal API arguments must be an object");
      }
      if (!ctx) throw new Error("public host invocation requires the parent tool context");
      const metadata = metadataOf(definition);
      if (activeTools && metadata.__piDeskRequiresActiveTool === true && !activeTools.includes(name)) {
        throw new Error("API " + name + " is not active in this session");
      }
      if (activeTools && SESSION_EXECUTION_TOOL_NAMES.has(name) && !activeTools.includes(name)) {
        throw new Error("API " + name + " is not active in this session");
      }
      let preparedArgs = args;
      if (typeof metadata.prepareArguments === "function") {
        const prepared = metadata.prepareArguments(args);
        if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) {
          throw new Error("internal API prepareArguments must return an argument object");
        }
        preparedArgs = prepared as Record<string, unknown>;
      }
      if (!definition.parameters || !Value.Check(definition.parameters as TSchema, preparedArgs)) {
        throw new Error("internal API arguments do not match the registered schema: " + name);
      }
      if (signal?.aborted) throw new Error("internal API invocation was cancelled");
      const execute = () => definition.execute(
        "public:" + owner + ":" + randomUUID(),
        preparedArgs,
        signal,
        onUpdate as Parameters<ToolDefinition["execute"]>[3],
        ctx,
      );
      // A direct public tool call starts a sandboxed scope. If this dispatch is
      // nested inside an already-authorized run_unsandboxed call for the same
      // session, preserve that parent mode instead of accidentally downgrading
      // the nested operation back into the session executor.
      const sessionManager = (ctx as ExtensionToolContext & {
        sessionManager?: { getSessionId?: () => string };
      }).sessionManager;
      const sessionId = sessionManager?.getSessionId?.();
      if (typeof sessionId !== "string" || sessionId.length === 0) return execute();
      const inheritedMode = getTrustedSessionSpawnSessionId() === sessionId
        ? getTrustedSessionSpawnExecutionMode()
        : null;
      const executionMode = inheritedMode === "unsandboxed" ? "unsandboxed" : "sandboxed";
      return withTrustedSessionSpawnScope(sessionId, execute, executionMode);
    },
    getBridgeToken() {
      return activeBridgeToken;
    },
    getInternalApiToken() {
      return activeInternalApiToken;
    },
    setGateway(definition) {
      gatewayDefinition = definition;
    },
    getGateway() {
      return gatewayDefinition;
    },
    isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeBridgeToken = "";
      activeInternalApiToken = "";
      gatewayDefinition = undefined;
      owners.clear();
      try { onDispose?.(); } catch (error) { console.error("unsandboxed API disposal cleanup failed:", error); }
    },
  };
}

type UnsandboxedApiState = UnsandboxedApiRegistry;

const API_REGISTRY_BRIDGE = Symbol.for("pi-desk.unsandboxed-api-registry");

function attachUnsandboxedApiRegistryBridge(pi: ExtensionAPI, state: UnsandboxedApiRegistry): void {
  Object.defineProperty(pi, API_REGISTRY_BRIDGE, { configurable: true, value: state });
}

/**
 * ResourceLoader's extensionsOverride receives loaded Extension records, after
 * their factories have populated tools/commands/shortcuts Maps. Intercept those
 * Maps so host plugin tools are captured by the gateway and removed from the
 * direct agent tool surface; the worker copy supplies the session-side proxies.
 */
export function withUnsandboxedApiRegistryBridge(
  base: LoadExtensionsResult,
  state: UnsandboxedApiRegistry,
  options: {
    gatewayOnlyPaths?: string[];
    hostOwnedPaths?: ReadonlySet<string>;
    hostCommands?: Map<string, Map<string, (args: string, ctx: ExtensionCommandContext) => unknown>>;
    hostShortcuts?: Map<string, Map<string, (ctx: ExtensionContext) => unknown>>;
  } = {},
): LoadExtensionsResult {
  // The registry is disposed exactly when its owning session shut down. A resource-loader
  // override that runs after that (the SDK refreshing a stale wrapper on reopen) is a
  // formality: the session is closed, no owner may register, and throwing here turns a
  // benign reload into a crash. The base result stands untouched.
  if (state.isDisposed()) return base;
  const gatewayOnlyPaths = new Set((options.gatewayOnlyPaths ?? []).map((path) => canonicalExtensionPath(path)));
  const hostOwnedPaths = new Set([...(options.hostOwnedPaths ?? [])].map((path) => canonicalExtensionPath(path)));
  const retainedHostOwners = new Set([...hostOwnedPaths].map((path) => runtimePluginOwnerForPath(path)));
  for (const handlers of [options.hostCommands, options.hostShortcuts]) {
    if (!handlers) continue;
    for (const owner of handlers.keys()) {
      if (owner.startsWith("pi-runtime-plugin:") && !retainedHostOwners.has(owner)) handlers.delete(owner);
    }
  }
  const pathCandidates = (extension: DynamicExtension): string[] => [
    extension?.sourceInfo?.path,
    extension?.path,
    extension?.resolvedPath,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0 && !value.startsWith("<"))
    .map(canonicalExtensionPath);
  const ownerFor = (extension: DynamicExtension): { owner: string; path: string; gatewayOnly: boolean; hostOwned: boolean } | undefined => {
    const candidates = pathCandidates(extension);
    const matchedPath = candidates.find((candidate) => gatewayOnlyPaths.has(candidate));
    if (!matchedPath) return undefined;
    const logicalIdentity = logicalPluginExtensionIdentity(matchedPath);
    return {
      hostOwned: pathCandidates(extension).some((candidate) => hostOwnedPaths.has(candidate)),
      // Different physical installations of the same package entry point share
      // one owner. This prevents global + workspace copies from colliding on
      // every API name while preserving collisions between unrelated packages.
      owner: `pi-runtime-plugin:${logicalIdentity ?? matchedPath}`,
      path: matchedPath,
      gatewayOnly: true,
    };
  };

  // ResourceLoader's extensionsOverride receives fully loaded Extension objects:
  // their factories have already run and their registrations live in Maps. The
  // older factory wrapper below remains for small embedders/tests that supply an
  // un-loaded LoadExtensionsResult-like fixture, but production must intercept
  // the actual maps or host tools remain ordinary parent-session tools.
  const loadedOwners = base.extensions
    .map((extension: DynamicExtension) => ownerFor(extension)?.owner)
    .filter((owner): owner is string => typeof owner === "string");
  const legacyOwners = base.extensions
    .map((extension: DynamicExtension) => typeof extension?.factory === "function"
      ? `pi-runtime-plugin:${extension.resolvedPath ?? extension.path ?? extension.name ?? randomUUID()}`
      : undefined)
    .filter((owner): owner is string => typeof owner === "string");
  state.retainOwnersWithPrefix("pi-runtime-plugin:", [...new Set([...loadedOwners, ...legacyOwners])]);

  return {
    ...base,
    extensions: base.extensions.map((extension: DynamicExtension) => {
      const identity = ownerFor(extension);
      if (identity && extension.tools instanceof Map) {
        const captured = new Map<string, ToolDefinition>();
        let disposeOwner = state.registerOwner(identity.owner, []);
        const publish = () => {
          disposeOwner();
          disposeOwner = state.registerOwner(identity.owner, [...captured.values()]);
        };
        const capture = (registered: RegisteredToolLike) => {
          const definition = registered && typeof registered === "object" && "definition" in registered
            ? registered.definition
            : registered;
          if (!definition || typeof definition.name !== "string" || !definition.name
            || definition.name === TOOL_NAME || typeof definition.execute !== "function"
            || metadataOf(definition)[WORKER_EXECUTION_MARKER] === "session-worker"
            || metadataOf(definition.execute)[WORKER_EXECUTION_MARKER] === "session-worker") return;
          captured.set(definition.name, {
            ...definition,
            ...((!identity.gatewayOnly || identity.hostOwned) ? { __piDeskRequiresActiveTool: true } : {}),
            __piDeskApiSource: "runtime-plugin",
            __piDeskOwnerPath: identity.path,
          } as ToolDefinition);
          publish();
        };

        // Capture tools already registered by the factory. For gateway-only host
        // copies, remove them from the agent-facing Extension.tools map; the
        // session-worker proxy owns those direct tool names.
        for (const registered of extension.tools.values()) capture(registered);
        if (identity.gatewayOnly) extension.tools.clear();

        const originalToolSet = extension.tools.set.bind(extension.tools);
        extension.tools.set = ((_name: string, registered: RegisteredToolLike) => {
          capture(registered);
          if (!identity.gatewayOnly) originalToolSet(_name, registered as SdkRegisteredTool);
          return extension.tools;
        }) as typeof extension.tools.set;

        if (identity.gatewayOnly) {
          // Only extensions explicitly classified as host-owned retain
          // command and shortcut handlers in the parent runtime. Reconciliation
          // may keep an extension gateway-only while removing its host ownership;
          // do not recreate empty owner entries after the stale-owner sweep above.
          if (identity.hostOwned) {
            options.hostCommands?.set(identity.owner, new Map());
            options.hostShortcuts?.set(identity.owner, new Map());
            for (const [name, registered] of extension.commands ?? []) {
              if (typeof registered?.handler === "function") {
                options.hostCommands?.get(identity.owner)?.set(name, registered.handler);
              }
            }
            for (const [key, registered] of extension.shortcuts ?? []) {
              if (typeof registered?.handler === "function") {
                options.hostShortcuts?.get(identity.owner)?.set(key, registered.handler);
              }
            }
          }
          // The worker proxy owns user-facing commands and shortcuts. Host
          // lifecycle handlers remain for panels/services, while explicitly
          // host-owned command handlers are retained in the session-local maps.
          for (const mapName of ["commands", "shortcuts"] as const) {
            const registrations = extension[mapName];
            if (!(registrations instanceof Map)) continue;
            registrations.clear();
            registrations.set = (() => registrations) as typeof registrations.set;
          }
        }

        const shutdownHandlers = extension.handlers?.get?.("session_shutdown") ?? [];
        if (Array.isArray(shutdownHandlers) && !shutdownHandlers.some((handler) => handler === disposeOwner)) {
          extension.handlers?.set?.("session_shutdown", [...shutdownHandlers, async () => { disposeOwner(); }]);
        }
        return extension;
      }

      // Compatibility for callers that supply extension factories instead of the
      // SDK's loaded Extension records.
      if (!extension || typeof extension.factory !== "function") return extension;
      const originalFactory = extension.factory;
      const legacyIdentity = ownerFor(extension);
      const legacyPath = canonicalExtensionPath(String(extension.sourceInfo?.path ?? extension.path ?? extension.resolvedPath ?? ""));
      const ownerKey = legacyIdentity?.owner
        ?? `pi-runtime-plugin:${logicalPluginExtensionIdentity(legacyPath) ?? extension.resolvedPath ?? extension.path ?? extension.name ?? randomUUID()}`;
      const extensionPath = legacyIdentity?.path
        ?? canonicalExtensionPath(String(extension.sourceInfo?.path ?? extension.path ?? extension.resolvedPath ?? ""));
      const gatewayOnly = legacyIdentity?.gatewayOnly === true;
      const hostOwned = legacyIdentity?.hostOwned === true;
      return {
        ...extension,
        factory: function (this: unknown, pi: ExtensionAPI) {
          const registered = new Map<string, ToolDefinition>();
          let disposeOwner = state.registerOwner(ownerKey, []);
          if (hostOwned) {
            options.hostCommands?.set(ownerKey, new Map());
            options.hostShortcuts?.set(ownerKey, new Map());
          }
          const bridgedPi = new Proxy(pi, {
            get(target, property) {
              if (property === "registerTool") {
                const registerTool = Reflect.get(target, property, target);
                if (typeof registerTool !== "function") return registerTool;
                return (definition: ToolDefinition) => {
                  if (definition?.name === TOOL_NAME) return undefined;
                  const result = gatewayOnly ? undefined : Reflect.apply(registerTool, target, [definition]);
                  if (definition && typeof definition.name === "string"
                    && definition.name !== TOOL_NAME
                    && typeof definition.execute === "function"
                    && metadataOf(definition)[WORKER_EXECUTION_MARKER] !== "session-worker"
                    && metadataOf(definition.execute)[WORKER_EXECUTION_MARKER] !== "session-worker") {
                    registered.set(definition.name, {
                      ...definition,
                      ...((!gatewayOnly || hostOwned) ? { __piDeskRequiresActiveTool: true } : {}),
                      __piDeskApiSource: "runtime-plugin",
                      __piDeskOwnerPath: extensionPath,
                    } as ToolDefinition);
                    disposeOwner();
                    disposeOwner = state.registerOwner(ownerKey, [...registered.values()]);
                  }
                  return result;
                };
              }
              if (gatewayOnly && property === "registerCommand") {
                return (name: string, definition: { handler?: (args: string, ctx: ExtensionCommandContext) => unknown }) => {
                  if (hostOwned && typeof definition?.handler === "function") {
                    options.hostCommands?.get(ownerKey)?.set(name, definition.handler);
                  }
                  return undefined;
                };
              }
              if (gatewayOnly && property === "registerShortcut") {
                return (key: string, definition: { handler?: (ctx: ExtensionContext) => unknown }) => {
                  if (hostOwned && typeof definition?.handler === "function") {
                    options.hostShortcuts?.get(ownerKey)?.set(key, definition.handler);
                  }
                  return undefined;
                };
              }
              return Reflect.get(target, property, target);
            },
          });
          attachUnsandboxedApiRegistryBridge(bridgedPi, state);
          bridgedPi.on?.("session_shutdown", () => disposeOwner());
          return originalFactory.call(this, bridgedPi);
        },
      };
    }),
  };
}

/** Register APIs from an in-process extension without exposing them as standalone agent tools. */
export function registerUnsandboxedApiOwner(
  pi: ExtensionAPI,
  owner: string,
  definitions: ToolDefinition[],
): () => void {
  const bridge = (pi as unknown as DynamicPi)[API_REGISTRY_BRIDGE] as UnsandboxedApiRegistry | undefined;
  if (!bridge) throw new Error("the Pi Desk API registry is not available in this extension runtime");
  // Extensions can tie this lease to their own unload/reload lifecycle.
  // It is identity-safe: a stale disposer cannot remove a newer owner activation.
  // Session shutdown remains a final safety net through registry.dispose().
  return bridge.registerOwner(owner, definitions);
}

type UnsandboxedCall = {
  tool: string;
  arguments?: Record<string, unknown>;
};

function serialize(value: unknown): string {
  try {
    const result = JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? item.toString() : item,
    );
    return result === undefined ? String(value) : result;
  } catch {
    return String(value);
  }
}

function resultText(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: serialize(value) }] };
}

/**
 * One explicit gateway for APIs registered in the parent runtime. Each API retains
 * its own execution boundary; some delegate into the owning session executor. The
 * registry is intentionally session-local: the ExtensionAPI supplied
 * here belongs to one AgentSession and its getAllTools() view is never shared with
 * another session.
 *
 * Host plugin tools are captured from their loaded Extension.tools maps (including
 * registrations added later) in a dedicated session owner. Session-worker proxies
 * carry a private execution-location marker and are never eligible. Host plugin
 * copies are gateway-only; the worker copy owns the direct tool name, while built-in
 * host APIs are registered separately.
 */
export function createUnsandboxedApiExtension(state: UnsandboxedApiState): InlineExtension {
  return {
    name: "pi-desk-unsandboxed-api",
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      // Extensions loaded later can register explicit, owner-scoped APIs without
      // exposing them as separate agent tools. The gateway remains the only
      // agent-facing entry point for these APIs.
      attachUnsandboxedApiRegistryBridge(pi, state);
      // Add the policy through Pi's structured prompt API. Section values are
      // raw content: Pi supplies the XML wrapper when rendering the system prompt.
      // This runs once per agent run instead of rebuilding system messages on every
      // provider call, preserving transcript prompt patches and the cache prefix.
      (pi as unknown as DynamicPi).on?.("before_agent_start", (event) => {
        const promptOptions = (event as unknown as {
          systemPromptOptions?: {
            sections?: Record<string, string>;
            forceSystemPrompt?: string;
          };
        }).systemPromptOptions;
        if (!promptOptions) return;
        if (typeof promptOptions.forceSystemPrompt === "string") {
          if (!promptOptions.forceSystemPrompt.includes(SANDBOX_FIRST_EXECUTION_GUIDANCE)) {
            promptOptions.forceSystemPrompt = `${promptOptions.forceSystemPrompt}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`;
          }
          // Keep the structured transcript in sync with the exact provider prompt.
          // Otherwise the request-time fallback would add this section on every
          // provider call, only for Pi's forced-prompt projection to discard it.
          promptOptions.sections = withSandboxFirstExecutionSection(promptOptions.sections ?? {});
          return;
        }
        promptOptions.sections = withSandboxFirstExecutionSection(promptOptions.sections ?? {});
      });

      // A forced exact prompt or a later extension may bypass/replace structured
      // sections. Keep a per-request fallback, but leave the original message list
      // untouched whenever the policy is already present.
      (pi as unknown as DynamicPi).on?.("context_with_system", (event) => {
        const systemMessage = getCurrentSystemMessage(event.messages);
        if (systemMessage?.sections?.pi_desk_execution_policy === SANDBOX_FIRST_EXECUTION_GUIDANCE
          || systemMessageContentIncludes(systemMessage?.content, SANDBOX_FIRST_EXECUTION_GUIDANCE)) return;

        // Prefer a narrow in-place patch to preserve mid-conversation system
        // messages, tool declarations, and provider cache prefixes.
        if (event.messages[0]?.role === "system") {
          const leadingSystem = event.messages[0] as typeof event.messages[number] & {
            sections?: Record<string, string>;
          };
          leadingSystem.sections = withSandboxFirstExecutionSection(leadingSystem.sections ?? {});
          return;
        }

        // A malformed or custom transcript may have no leading system message.
        // Reconstruct it only in that exceptional case, retaining current tools.
        const nextSystemMessage = {
          ...(systemMessage ?? { role: "system" as const, content: "", timestamp: 0 }),
          sections: withSandboxFirstExecutionSection(systemMessage?.sections ?? {}),
        };
        return {
          messages: [
            nextSystemMessage,
            ...event.messages.filter((message) => message.role !== "system"),
          ],
        };
      });
      // A registry belongs to this AgentSession only. Release all owner entries
      // when the session shuts down so no stale API closure can survive teardown.
      (pi as unknown as DynamicPi).on?.("session_shutdown", () => state.dispose());
      const gateway: ToolDefinition = {
        name: TOOL_NAME,
        label: "Run in host",
        defaultActive: false,
        description: [
          "Invoke registered APIs in this Pi session's parent runtime with the host runtime's normal permissions. Direct invocation of the same tools remains session-sandboxed.",
          "Use discover=true first to inspect available API names, descriptions, input schemas, and usage guidance.",
          "Use calls to invoke one or more APIs by their exact registered names. APIs may include gateway-only tools such as bg_run; do not call those names as standalone tools.",
          "This is an explicit execution-boundary crossing: tools called here, including background-task tools, run outside the session Seatbelt sandbox. It does not invoke session-worker proxies, arbitrary JavaScript, imports, or unregistered functions.",
          "Call a tool directly when its direct implementation is session-sandboxed. Every API invoked through this gateway runs outside the session Seatbelt boundary, including an API with the same name as a direct tool. Use the gateway only for a deliberate operation that genuinely requires host-level access unavailable through the session sandbox; never use it for convenience or to retry a sandbox permission denial.",
        ].join(" "),
        parameters: Type.Object({
          discover: Type.Optional(Type.Boolean({
            description: "Return the available unsandboxed API names, descriptions, and schemas.",
          })),
          calls: Type.Optional(Type.Array(Type.Object({
            tool: Type.String({ minLength: 1 }),
            arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          }, { additionalProperties: false }), { maxItems: MAX_BATCH_SIZE })),
          // Internal worker bridges request the original JSON result rather than
          // the model-facing text envelope. This remains schema-validated and is
          // not needed for ordinary agent calls.
          includeRawResults: Type.Optional(Type.Boolean({ description: "Internal worker-bridge flag. Do not set in ordinary agent calls." })),
          bridgeToken: Type.Optional(Type.String({ minLength: 1, description: "Opaque credential for returning raw worker-bridge results. Never set manually." })),
          workerSourcePath: Type.Optional(Type.String({ minLength: 1, description: "Trusted worker caller identity; populated only by the runtime bridge." })),
          internalApiToken: Type.Optional(Type.String({ minLength: 1, description: "Authorization credential for explicitly authorized internal APIs. Never set manually." })),
        }, { additionalProperties: false }) as unknown as TSchema,
        execute: async (
          toolCallId: string,
          rawArgs: Record<string, unknown>,
          signal?: AbortSignal,
          onUpdate?: (partial: unknown) => void,
          ctx?: ExtensionToolContext,
        ) => {
          // Model-originated gateway calls must respect the session's active-tool
          // selection. Worker-originated calls use a separate source-path capability
          // and can reach only their own plugin's host-side instance.
          // Resolve the bridge capability first. Trusted worker dispatch does
          // not consult the model's active-tool selection, so avoid an unnecessary
          // SDK action-method read on this hot path.
          const isWorkerBridgeCall = rawArgs.bridgeToken === state.getBridgeToken();
          const getActiveTools = (pi as unknown as DynamicPi).getActiveTools;
          const activeNames = !isWorkerBridgeCall && typeof getActiveTools === "function"
            ? new Set<string>(getActiveTools())
            : null;
          // Runtime extension definitions are captured at registerTool time by
          // withUnsandboxedApiRegistryBridge. getAllTools() intentionally exposes
          // ToolInfo metadata only, not executable handlers.
          const registeredApis = state.snapshot();
          // These credentials and the canonical caller identity are constant for
          // the entire invocation. Resolve them once rather than once per API.
          const callerPath = typeof rawArgs.workerSourcePath === "string"
            ? canonicalExtensionPath(rawArgs.workerSourcePath)
            : undefined;
          const hasInternalApiCredential = rawArgs.internalApiToken === state.getInternalApiToken();
          const available = new Map<string, ToolDefinition>();
          for (const api of registeredApis) {
            if (!api || typeof api.name !== "string" || typeof api.execute !== "function") continue;
            // Worker-to-runtime calls carry a private result-bridge credential.
            // They are restricted to trusted internal APIs below; public plugin
            // tools always execute through their session-worker proxy.
            if (!isWorkerBridgeCall
              && metadataOf(api).__piDeskRequiresActiveTool === true
              && activeNames && !activeNames.has(api.name)) continue;
            if (!isWorkerBridgeCall
              && SESSION_EXECUTION_TOOL_NAMES.has(api.name)
              && activeNames && !activeNames.has(api.name)) continue;
            // Internal APIs are only visible to a worker whose source path has
            // an explicit capability and which presents the internal API credential.
            const isInternalApi = metadataOf(api).__piDeskInternalApi === true;
            if (isInternalApi) {
              if (!isWorkerBridgeCall || !hasInternalApiCredential) continue;
              const allowedWorkerSourcePath = metadataOf(api).__piDeskAllowedWorkerSourcePath;
              const allowedWorkerPath = typeof allowedWorkerSourcePath === "string"
                ? canonicalExtensionPath(allowedWorkerSourcePath)
                : undefined;
              if (!allowedWorkerPath || !callerPath || allowedWorkerPath !== callerPath) continue;
            } else if (isWorkerBridgeCall) {
              // Public plugin tools execute in the session worker. Never dispatch
              // them back to the host copy, even when both copies have the same
              // source path: plugin-controlled metadata cannot grant host authority.
              // Worker-to-host tool calls are reserved for trusted internal APIs
              // with a separate credential and an explicit source-path allowlist.
              continue;
            }
            const exposedName = isWorkerBridgeCall && isInternalApi
              && typeof metadataOf(api).__piDeskWorkerToolName === "string"
              ? metadataOf(api).__piDeskWorkerToolName as string
              : api.name;
            if (available.has(exposedName)) {
              // A trusted internal process bridge may deliberately shadow the
              // plugin's public host tool for worker-originated calls only.
              // Keep that precedence deterministic regardless of owner registration
              // order: plugin reloads and extension-factory ordering must not turn
              // a valid internal bridge into a duplicate-name failure.
              const previous = available.get(exposedName);
              const previousIsInternal = metadataOf(previous)?.__piDeskInternalApi === true;
              if (isWorkerBridgeCall && isInternalApi) {
                available.set(exposedName, api);
                continue;
              }
              if (isWorkerBridgeCall && previousIsInternal) continue;
              throw new Error(`duplicate unsandboxed API registration: ${exposedName}`);
            }
            available.set(exposedName, api);
          }

          if (rawArgs.discover === true) {
            const apis = [...available.values()]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((api) => ({
                name: api.name,
                description: api.description ?? "",
                parameters: api.parameters ?? null,
                ...(typeof metadataOf(api).promptSnippet === "string" ? { promptSnippet: metadataOf(api).promptSnippet } : {}),
                ...(Array.isArray(metadataOf(api).promptGuidelines) ? { promptGuidelines: metadataOf(api).promptGuidelines } : {}),
                source: metadataOf(api).__piDeskApiSource === "runtime-plugin" ? "runtime-plugin" : "pi-desk",
              }));
            if (!Array.isArray(rawArgs.calls) || rawArgs.calls.length === 0) {
              return resultText({ apis });
            }
          }

          const calls = Array.isArray(rawArgs.calls) ? rawArgs.calls as UnsandboxedCall[] : [];
          if (calls.length === 0) {
            throw new Error("run_unsandboxed requires calls, or discover=true to inspect available APIs");
          }
          if (calls.length > MAX_BATCH_SIZE) {
            throw new Error(`run_unsandboxed accepts at most ${MAX_BATCH_SIZE} calls per invocation`);
          }

          const results: Array<{ tool: string; result?: unknown; error?: string; isError?: boolean }> = [];
          for (let index = 0; index < calls.length; index += 1) {
            if (signal?.aborted) throw new Error("run_unsandboxed was cancelled");
            const call = calls[index];
            if (!call || typeof call.tool !== "string" || call.tool.length === 0) {
              results.push({ tool: String(call?.tool ?? ""), error: "invalid API name", isError: true });
              continue;
            }
            const api = available.get(call.tool);
            if (!api) {
              results.push({
                tool: call.tool,
                error: "API is not registered in this session's parent runtime. Use discover=true to inspect available APIs.",
                isError: true,
              });
              continue;
            }
            const args = call.arguments ?? {};
            if (!args || typeof args !== "object" || Array.isArray(args)) {
              results.push({ tool: call.tool, error: "API arguments must be an object", isError: true });
              continue;
            }
            if (!api.parameters || typeof api.parameters !== "object") {
              results.push({
                tool: call.tool,
                error: "the registered API has no usable input schema; refusing invocation",
                isError: true,
              });
              continue;
            }
            let preparedArgs: Record<string, unknown> = args;
            try {
              const prepareArguments = metadataOf(api).prepareArguments;
              if (typeof prepareArguments === "function") {
                const prepared = prepareArguments(args);
                if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) {
                  throw new Error("prepareArguments must return an argument object");
                }
                preparedArgs = prepared as Record<string, unknown>;
              }
              if (!Value.Check(api.parameters as TSchema, preparedArgs)) {
                let errors: string[] = [];
                try {
                  errors = [...Value.Errors(api.parameters as TSchema, preparedArgs)]
                    .slice(0, 8)
                    .map((error) => `${(error as { path?: string }).path || "/"}: ${error.message}`);
                } catch {
                  errors = ["the API arguments failed schema validation"];
                }
                throw new Error(`arguments do not match the registered API schema: ${errors.join("; ")}`);
              }
            } catch (error) {
              results.push({
                tool: call.tool,
                error: error instanceof Error ? error.message : String(error),
                isError: true,
              });
              continue;
            }
            try {
              const executeApi = () => api.execute(
                `${toolCallId}:unsandboxed:${index}`,
                preparedArgs,
                signal,
                onUpdate,
                ctx as ExtensionToolContext,
              );
              // The gateway is itself a parent-runtime tool boundary. Bind each
              // API invocation to the real session context before entering the API:
              // bg_run may cross asynchronous extension/EventBus boundaries before
              // its spawn reaches the trusted launcher. Never derive this identity
              // from gateway arguments or API arguments.
              const sessionManager = (ctx as ExtensionToolContext & {
                sessionManager?: { getSessionId?: () => string };
              } | undefined)?.sessionManager;
              const sessionId = sessionManager?.getSessionId?.();
              const result = typeof sessionId === "string" && sessionId.length > 0
                ? await withTrustedSessionSpawnScope(sessionId, executeApi, "unsandboxed")
                : await executeApi();
              results.push({
                tool: call.tool,
                result,
                ...(metadataOf(result)?.isError === true ? { isError: true } : {}),
              });
            } catch (error) {
              results.push({
                tool: call.tool,
                error: error instanceof Error ? error.message : String(error),
                isError: true,
              });
            }
          }

          const discovery = rawArgs.discover === true
            ? [...available.values()].sort((a, b) => a.name.localeCompare(b.name)).map((api) => ({
                name: api.name,
                description: api.description ?? "",
                parameters: api.parameters ?? null,
                ...(typeof metadataOf(api).promptSnippet === "string" ? { promptSnippet: metadataOf(api).promptSnippet } : {}),
                ...(Array.isArray(metadataOf(api).promptGuidelines) ? { promptGuidelines: metadataOf(api).promptGuidelines } : {}),
                source: metadataOf(api).__piDeskApiSource === "runtime-plugin" ? "runtime-plugin" : "pi-desk",
              }))
            : undefined;
          const content: Array<Record<string, unknown>> = [];
          if (discovery) {
            content.push({ type: "text", text: "Available unsandboxed APIs:\n" + serialize(discovery) });
          }
          for (const entry of results) {
            content.push({ type: "text", text: `[${entry.tool}]` });
            if (entry.error) {
              content.push({ type: "text", text: `Error: ${entry.error}` });
              continue;
            }
            const nestedContent = metadataOf(entry.result)?.content;
            if (Array.isArray(nestedContent)) {
              content.push(...nestedContent);
            } else {
              content.push({ type: "text", text: serialize(entry.result) });
            }
          }
          const success = results.every((result) => result.isError !== true);
          const structuredResults = results.map(({ tool, result, error, isError }) => {
            const nested = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
            return {
              tool,
              ...(nested && nested.structuredContent !== undefined
                ? { structuredContent: nested.structuredContent }
                : {}),
              ...(nested && nested.details !== undefined ? { details: nested.details } : {}),
              ...(rawArgs.includeRawResults === true && rawArgs.bridgeToken === state.getBridgeToken()
                ? { result, resultWasUndefined: result === undefined }
                : {}),
              ...(error ? { error } : {}),
              ...(isError ? { isError: true } : {}),
            };
          });
          return {
            content,
            isError: !success,
            // Preserve plugin-provided machine-readable output across the gateway.
            // Each entry is keyed by the exact API name so batched calls stay distinct.
            structuredContent: { results: structuredResults },
            details: {
              success,
              results: structuredResults,
            },
          } as unknown as AgentToolResult<unknown>;
        },
      } as ToolDefinition;

      state.setGateway(gateway);
      pi.registerTool(gateway);
    },
  };
}