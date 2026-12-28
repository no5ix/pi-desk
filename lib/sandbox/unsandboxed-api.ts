import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
  ExtensionAPI,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const TOOL_NAME = "run_unsandboxed";
const MAX_BATCH_SIZE = 16;
const SESSION_EXECUTION_TOOL_NAMES = new Set([
  "read", "write", "edit", "grep", "find", "ls", "bash", "run_in_host",
]);
const WORKER_EXECUTION_MARKER = "__piDeskExecutionLocation";

type UnsandboxedApiState = {
  /** Built-in APIs are supplied after session services are assembled. */
  current: ToolDefinition[];
};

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
 * One explicit gateway for APIs whose implementations execute in the unsandboxed
 * runtime. The registry is intentionally session-local: the ExtensionAPI supplied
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
      const gateway: ToolDefinition = {
        name: TOOL_NAME,
        label: "Run unsandboxed",
        defaultActive: false,
        description: [
          "Invoke registered APIs in this Pi session's unsandboxed runtime.",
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
          const builtinApis = state.current;
          const builtinByName = new Map<string, ToolDefinition>();
          for (const api of builtinApis) {
            if (!api || typeof api.name !== "string" || typeof api.execute !== "function") continue;
            if (activeNames && !activeNames.has(api.name)) continue;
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
                error: "API is not registered in this session's unsandboxed runtime. Use discover=true to inspect available APIs.",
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
