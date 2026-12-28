import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
  ExtensionAPI,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const TOOL_NAME = "run_in_host";
const MAX_BATCH_SIZE = 16;
const SESSION_EXECUTION_TOOL_NAMES = new Set([
  "read", "write", "edit", "grep", "find", "ls", "bash",
]);
const WORKER_EXECUTION_MARKER = "__piDeskExecutionLocation";

export type UnsandboxedApiRegistry = {
  /** Atomically replace all APIs owned by one session component. */
  registerOwner(owner: string, definitions: ToolDefinition[]): void;
  /** Remove every API owned by a component that is being unloaded. */
  unregisterOwner(owner: string): void;
  /** Snapshot the APIs currently registered in this session. */
  snapshot(): ToolDefinition[];
  /** Opaque in-memory credential for trusted worker-to-parent API result delivery. */
  getBridgeToken(): string;
  /** Release all registrations when the owning AgentSession shuts down. */
  dispose(): void;
};

export function createUnsandboxedApiRegistry(bridgeToken = randomUUID()): UnsandboxedApiRegistry {
  const owners = new Map<string, Map<string, ToolDefinition>>();
  let disposed = false;
  let activeBridgeToken = bridgeToken;
  return {
    registerOwner(owner, definitions) {
      if (disposed) throw new Error("unsandboxed API registry is disposed");
      if (!owner || typeof owner !== "string") throw new Error("unsandboxed API owner must be a non-empty string");
      if (!Array.isArray(definitions)) throw new Error("unsandboxed API definitions must be an array");
      const next = new Map<string, ToolDefinition>();
      for (const definition of definitions) {
        if (!definition || typeof definition.name !== "string" || !definition.name
          || typeof definition.execute !== "function" || !definition.parameters) {
          throw new Error("unsandboxed API registration requires a name, input schema, and execute handler");
        }
        if (next.has(definition.name)) throw new Error(`duplicate unsandboxed API name for owner ${owner}: ${definition.name}`);
        next.set(definition.name, definition);
      }
      for (const [otherOwner, entries] of owners) {
        if (otherOwner === owner) continue;
        for (const name of next.keys()) {
          if (entries.has(name)) throw new Error(`unsandboxed API name collision between owners ${otherOwner} and ${owner}: ${name}`);
        }
      }
      if (next.size === 0) owners.delete(owner);
      else owners.set(owner, next);
    },
    unregisterOwner(owner) {
      owners.delete(owner);
    },
    snapshot() {
      return [...owners.values()].flatMap((entries) => [...entries.values()]);
    },
    getBridgeToken() {
      return activeBridgeToken;
    },
    dispose() {
      disposed = true;
      activeBridgeToken = "";
      owners.clear();
    },
  };
}

type UnsandboxedApiState = UnsandboxedApiRegistry;

const API_REGISTRY_BRIDGE = Symbol.for("pi-desk.unsandboxed-api-registry");

/** Register APIs from an in-process extension without exposing them as standalone agent tools. */
export function registerUnsandboxedApiOwner(
  pi: ExtensionAPI,
  owner: string,
  definitions: ToolDefinition[],
): void {
  const bridge = (pi as any)[API_REGISTRY_BRIDGE] as UnsandboxedApiRegistry | undefined;
  if (!bridge) throw new Error("the Pi Desk API registry is not available in this extension runtime");
  bridge.registerOwner(owner, definitions);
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
 * Runtime plugin tools are discovered from the live Pi registry. Session-worker
 * proxies carry a private execution-location marker and are never eligible.
 * Built-in host APIs are passed separately so the ordinary session bash/write/edit
 * tools can never be mistaken for their unsandboxed counterparts.
 */
export function createUnsandboxedApiExtension(state: UnsandboxedApiState): InlineExtension {
  return {
    name: "pi-desk-unsandboxed-api",
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      // Extensions loaded later can register explicit, owner-scoped APIs without
      // exposing them as separate agent tools. The gateway remains the only
      // agent-facing entry point for these APIs.
      Object.defineProperty(pi, API_REGISTRY_BRIDGE, {
        configurable: true,
        value: state,
      });
      // A registry belongs to this AgentSession only. Release all owner entries
      // when the session shuts down so no stale API closure can survive teardown.
      (pi as any).on?.("session_shutdown", () => state.dispose());
      const gateway: ToolDefinition = {
        name: TOOL_NAME,
        label: "Run in host",
        defaultActive: false,
        description: [
          "Invoke registered APIs in this Pi session's parent runtime. Each API retains its own execution boundary and may delegate to the owning session executor.",
          "Use discover=true to inspect available API names, descriptions, and input schemas.",
          "Use calls to invoke one or more APIs by their exact registered names.",
          "This is an explicit execution-boundary crossing. It does not invoke session-worker proxies, ordinary sandboxed tools, arbitrary JavaScript, imports, or unregistered functions.",
          "For host shell and file operations, use the registered bash, write, and edit APIs here; ordinary bash/write/edit remain session-sandboxed.",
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
          bridgeToken: Type.Optional(Type.String({ minLength: 1, description: "Opaque per-session internal credential. Never set manually." })),
        }, { additionalProperties: false }) as any,
        execute: async (
          toolCallId: string,
          rawArgs: Record<string, unknown>,
          signal?: AbortSignal,
          onUpdate?: (partial: any) => void,
          ctx?: any,
        ) => {
          // The gateway must not bypass a session's active-tool selection. This is
          // especially important for host bash/write/edit: their unsandboxed APIs
          // are available only when the corresponding ordinary capability is active.
          const activeNames = typeof (pi as any).getActiveTools === "function"
            ? new Set<string>((pi as any).getActiveTools())
            : null;
          const builtinApis = state.snapshot();
          const builtinByName = new Map<string, ToolDefinition>();
          for (const api of builtinApis) {
            if (!api || typeof api.name !== "string" || typeof api.execute !== "function") continue;
            // Registered APIs are intentionally reachable through the one gateway;
            // active-tool selection applies to the gateway itself, not to each API
            // name (which is not separately exposed to the model). Preserve the
            // capability gate for the built-in host shell/file APIs.
            if (SESSION_EXECUTION_TOOL_NAMES.has(api.name) && activeNames && !activeNames.has(api.name)) continue;
            // Internal APIs (for example Context Mode's process bridge) are only
            // visible when the caller proves it holds this session's bridge token.
            if ((api as any).__piDeskInternalApi === true && rawArgs.bridgeToken !== state.getBridgeToken()) continue;
            if (builtinByName.has(api.name)) {
              throw new Error(`duplicate built-in unsandboxed API registration: ${api.name}`);
            }
            builtinByName.set(api.name, api);
          }

          const runtimeTools = pi.getAllTools() as ToolDefinition[];
          const runtimeByName = new Map<string, ToolDefinition>();
          for (const api of runtimeTools) {
            if (!api || typeof api.name !== "string" || typeof api.execute !== "function") continue;
            if (activeNames && !activeNames.has(api.name)) continue;
            if (api.name === TOOL_NAME) continue;
            // A plugin may intentionally replace a Pi coding tool (for example,
            // pi-fff replacing read/grep). Keep those plugin-owned APIs eligible;
            // exclude only the ordinary session tool definitions themselves.
            if (SESSION_EXECUTION_TOOL_NAMES.has(api.name) && !(api as any).sourceInfo) continue;
            if ((api as any)[WORKER_EXECUTION_MARKER] === "session-worker"
              || (api.execute as any)[WORKER_EXECUTION_MARKER] === "session-worker") continue;
            if (builtinByName.has(api.name)) {
              throw new Error(`unsandboxed API name collision between a pi-desk built-in and runtime plugin: ${api.name}`);
            }
            runtimeByName.set(api.name, api);
          }

          const available = new Map<string, ToolDefinition>([
            ...runtimeByName.entries(),
            ...builtinByName.entries(),
          ]);

          if (rawArgs.discover === true) {
            const apis = [...available.values()]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((api) => ({
                name: api.name,
                description: api.description ?? "",
                parameters: api.parameters ?? null,
                source: builtinByName.has(api.name) ? "pi-desk" : "runtime-plugin",
              }));
            if (!Array.isArray(rawArgs.calls) || rawArgs.calls.length === 0) {
              return resultText({ apis });
            }
          }

          const calls = Array.isArray(rawArgs.calls) ? rawArgs.calls as UnsandboxedCall[] : [];
          if (calls.length === 0) {
            throw new Error("run_in_host requires calls, or discover=true to inspect available APIs");
          }
          if (calls.length > MAX_BATCH_SIZE) {
            throw new Error(`run_in_host accepts at most ${MAX_BATCH_SIZE} calls per invocation`);
          }

          const results: Array<{ tool: string; result?: unknown; error?: string; isError?: boolean }> = [];
          for (let index = 0; index < calls.length; index += 1) {
            if (signal?.aborted) throw new Error("run_in_host was cancelled");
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
            {
              let valid = false;
              try {
                valid = Value.Check(api.parameters as any, args);
              } catch (error) {
                results.push({
                  tool: call.tool,
                  error: `the registered API schema could not be validated safely: ${error instanceof Error ? error.message : String(error)}`,
                  isError: true,
                });
                continue;
              }
              if (!valid) {
                let errors: string[] = [];
                try {
                  errors = [...Value.Errors(api.parameters as any, args)]
                    .slice(0, 8)
                    .map((error) => `${error.path || "/"}: ${error.message}`);
                } catch {
                  errors = ["the API arguments failed schema validation"];
                }
                results.push({
                  tool: call.tool,
                  error: `arguments do not match the registered API schema: ${errors.join("; ")}`,
                  isError: true,
                });
                continue;
              }
            }
            try {
              const result = await api.execute(
                `${toolCallId}:unsandboxed:${index}`,
                args,
                signal,
                onUpdate,
                ctx,
              );
              results.push({
                tool: call.tool,
                result,
                ...((result as any)?.isError === true ? { isError: true } : {}),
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
                source: builtinByName.has(api.name) ? "pi-desk" : "runtime-plugin",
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
            const nestedContent = (entry.result as any)?.content;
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
              ...(rawArgs.includeRawResults === true && rawArgs.bridgeToken === state.getBridgeToken() && result !== undefined ? { result } : {}),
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
          } as any;
        },
      } as ToolDefinition;

      pi.registerTool(gateway);
    },
  };
}
