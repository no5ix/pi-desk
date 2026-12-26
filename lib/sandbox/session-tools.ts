// Runtime-side relay tool definitions: pi's own built-in tool definitions with the
// execution moved into the owning session's sandbox executor.
//
// Why this shape:
//  - A custom tool registered under a built-in name REPLACES the built-in tool in
//    pi's tool registry, so the model sees the same names, schemas, descriptions,
//    renderers, and prompt contributions as plain pi.
//  - For bash the relay keeps pi's real bash tool code running in the runtime and
//    only replaces BashOperations - the supported SDK seam ("override these to
//    delegate command execution to remote systems") - so truncation, the full
//    output file, PI_* environment, timeouts, and cancellation behave exactly like
//    pi, while the process itself spawns inside the session's OS profile.
//  - For read/write/edit/grep/find/ls the tool implementation (including the
//    ripgrep/find processes grep and find spawn) runs INSIDE the session executor,
//    one RPC per call, on the vendored pi tool bundle - a model-controlled fs
//    operation never touches the shared runtime's filesystem.
//  - Routing is by closure over the trusted owner session id. The tool arguments
//    cannot select an executor, and a missing/dead executor fails closed: there is
//    no local fallback path in these definitions.
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";
import { createProjectCommandBashOperations } from "../project-command-env.ts";
import { COMMAND_CEILING_MS, COMMAND_TIMEOUT_MS } from "../command-timeout.ts";
import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";

export const SESSION_SANDBOX_TOOL_NAMES = ["read", "write", "edit", "grep", "find", "ls", "bash"] as const;
export type SessionSandboxToolName = (typeof SESSION_SANDBOX_TOOL_NAMES)[number];

export type SessionSandboxToolDeps = {
  /** The worker session whose executor performs this session's operations. For a
   *  worker it is its own id; for a subagent and for the supervisor's evaluator it
   *  is the owning worker's id - host code, never a model argument. */
  ownerSessionId: string;
  cwd: string;
  /** Trusted runtime callback; absence means out-of-sandbox commands fail closed. */
  requestSentinelApproval?: (request: { command: string; cwd: string; env?: NodeJS.ProcessEnv; analysis: ReturnType<typeof analyzeBashCommand>; signal?: AbortSignal }) => Promise<{ decision: "approve" | "deny"; reason?: string; requestId: string }>;
  names?: readonly SessionSandboxToolName[];
  readOptions?: { autoResizeImages?: boolean };
  bashOptions?: { commandPrefix?: string | undefined; shellPath?: string | undefined };
  /** Live read of the session's current model, for the read tool's image rules. */
  getModel?: () => { id: string; input: string[]; inputLimits?: { images?: { resize?: Record<string, unknown> } } } | undefined;
};

/** The only fs-tool relay: forward the whole tool call to the owning executor. */
function relayToolCall(
  deps: SessionSandboxToolDeps,
  toolName: Exclude<SessionSandboxToolName, "bash">,
) {
  return async function execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<{ content: unknown[]; details?: unknown; structuredContent?: unknown }> {
    const registry = getSessionExecutorRegistry();
    const opts = toolName === "read"
      ? {
          autoResizeImages: deps.readOptions?.autoResizeImages ?? true,
          resizeOptions: deps.getModel?.()?.inputLimits?.images?.resize,
        }
      : undefined;
    if (signal?.aborted) throw new Error("aborted");
    // Fail closed: no record, no executor, no sandboxed execution - and no
    // runtime-local fallback. The error text says so, because a model that sees a
    // bare failure is better informed than one that gets unsandboxed success.
    const result = (await registry.callTool(deps.ownerSessionId, toolName, params, deps.cwd, opts)) as {
      content?: unknown[];
      details?: unknown;
      structuredContent?: unknown;
    };
    if (toolName === "read" && Array.isArray(result.content)) {
      const model = deps.getModel?.();
      if (model && !model.input.includes("image") && result.content.some((block) => (block as { type?: string })?.type === "image")) {
        // pi's read tool marks this with the real ctx.model; the executor runs with
        // an empty ctx stub, so the display detail is applied here with the live model.
        result.details = { ...(result.details as object | undefined), imageUnsupportedByModel: model.id };
      }
    }
    return { content: result.content ?? [], details: result.details, structuredContent: result.structuredContent };
  };
}

/**
 * bash keeps pi's execute() in the runtime (truncation, the full-output file,
 * PI_* environment, onUpdate streaming, and cancellation). Ordinary commands
 * spawn in the owning session executor; Sentinel-approved commands spawn once
 * through the trusted host launcher without the Seatbelt profile. The project
 * command wrapper continues to own environment sanitization and timeouts.
 */
export function createRelayBashOperations(deps: SessionSandboxToolDeps): BashOperations {
  const sessionSpawn: BashOperations = {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      const registry = getSessionExecutorRegistry();
      const analysis = analyzeBashCommand({ command, cwd, workspaceRoots: registry.getSessionWritableRoots(deps.ownerSessionId) });
      if (analysis.requiresSentinel) {
        if (!deps.requestSentinelApproval) {
          throw new Error("Sentinel approval is required for this command, but no Sentinel evaluator is available; nothing was executed");
        }
        const verdict = await deps.requestSentinelApproval({ command, cwd, env, analysis, signal });
        if (signal?.aborted) throw new Error("Sentinel permission request was cancelled");
        if (verdict?.decision !== "approve") {
          throw new Error(verdict?.reason || "Sentinel denied this Bash invocation; nothing was executed");
        }
        const result = await registry.runApprovedBash(deps.ownerSessionId, {
          command,
          cwd,
          env,
          timeout,
          onData,
          signal,
          shellPath: deps.bashOptions?.shellPath,
          requestId: verdict.requestId,
        });
        return { exitCode: result.exitCode };
      }
      const result = await registry.runBash(deps.ownerSessionId, {
        command,
        cwd,
        env,
        timeout,
        onData,
        signal,
      });
      return { exitCode: result.exitCode };
    },
  };
  return createProjectCommandBashOperations({
    shellPath: deps.bashOptions?.shellPath,
    localOperations: sessionSpawn,
    defaultTimeoutMs: COMMAND_TIMEOUT_MS,
    ceilingMs: COMMAND_CEILING_MS,
  });
}

/**
 * Build the replacement tool definitions for one session. Pass the result as
 * customTools to createAgentSessionFromServices: registration under a built-in
 * name replaces the built-in implementation, and the session's normal tool
 * allow-list (resolveActiveToolNames, presets, the chat and evaluator rules) keeps
 * deciding which of them are active.
 */
export function createSessionSandboxToolDefinitions(deps: SessionSandboxToolDeps): ToolDefinition[] {
  const names = deps.names ?? SESSION_SANDBOX_TOOL_NAMES;
  const definitions: ToolDefinition[] = [];
  const relay = (base: ToolDefinition, toolName: Exclude<SessionSandboxToolName, "bash">) => {
    definitions.push({ ...base, execute: relayToolCall(deps, toolName) as ToolDefinition["execute"] });
  };
  for (const name of names) {
    switch (name) {
      case "read":
        relay(createReadToolDefinition(deps.cwd, { autoResizeImages: deps.readOptions?.autoResizeImages ?? true }) as unknown as ToolDefinition, "read");
        break;
      case "write":
        relay(createWriteToolDefinition(deps.cwd) as unknown as ToolDefinition, "write");
        break;
      case "edit":
        relay(createEditToolDefinition(deps.cwd) as unknown as ToolDefinition, "edit");
        break;
      case "grep":
        relay(createGrepToolDefinition(deps.cwd) as unknown as ToolDefinition, "grep");
        break;
      case "find":
        relay(createFindToolDefinition(deps.cwd) as unknown as ToolDefinition, "find");
        break;
      case "ls":
        relay(createLsToolDefinition(deps.cwd) as unknown as ToolDefinition, "ls");
        break;
      case "bash": {
        const bash = createBashToolDefinition(deps.cwd, {
          commandPrefix: deps.bashOptions?.commandPrefix,
          shellPath: deps.bashOptions?.shellPath,
          operations: createRelayBashOperations(deps),
        });
        definitions.push({
          ...bash,
          description: `${bash.description}

Pi Desk security boundary: run the exact command needed for the user's task through this Bash tool. Do not try to bypass the session sandbox or Sentinel by switching to another shell, tool, or background runner. Commands that need review are sent to the owning session's Sentinel, which retrieves active-branch user history through its read-only history tool. A denial or execution error means this invocation is not confirmed to have run; do not retry it through bg_run, a subagent, another shell, or another tool. Never claim that a denied or failed write changed a file, and never infer the file's current contents from a denied command. Verify state with an available read-only tool when necessary. Narrow the command to the required paths and operation, or choose a genuinely safe alternative. Foreground Sentinel approval is limited to the exact reviewed invocation. Background-task approval is only a host policy preflight; in strict mode the task remains inside this session's Seatbelt sandbox.`,
        } as unknown as ToolDefinition);
        break;
      }
    }
  }
  return definitions;
}
