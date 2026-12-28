import Type from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { runContextModeProcess } from "./process.mjs";
import { getSessionExecutorRegistry } from "../sandbox/session-executor-registry.mjs";
import { canonicalPath } from "../sandbox/core.mjs";

/** Generic runtime API used by Context Mode's isolated worker for process execution. */
export function createContextModeHostApiDefinition(options: {
  ownerSessionId: string;
  cwd: string;
  bridgeToken: string;
  requestSentinelApproval?: (request: any) => Promise<any>;
}): ToolDefinition {
  return {
    name: "ctx_execute",
    __piDeskInternalApi: true,
    label: "Context Mode host process",
    description: "Execute a Context Mode process through the owning session's process boundary. Intended for the Context Mode worker bridge; use the normal ctx_execute tool for agent requests.",
    parameters: Type.Object({
      bridgeToken: Type.String({ minLength: 1 }),
      argv: Type.Array(Type.String(), { minItems: 1, maxItems: 256 }),
      cwd: Type.String(),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      timeoutMs: Type.Optional(Type.Number()),
      maxBytes: Type.Optional(Type.Number()),
      operation: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }, { additionalProperties: false }) as any,
    execute: async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
      if (params.bridgeToken !== options.bridgeToken) {
        throw new Error("ctx_execute is an internal Context Mode runtime API; direct invocation is not permitted");
      }
      const { bridgeToken: _bridgeToken, ...request } = params;
      const registry = getSessionExecutorRegistry();
      if (!registry.getSession(options.ownerSessionId)) {
        throw new Error("the Context Mode session executor is unavailable");
      }
      return runContextModeProcess({
        registry,
        sessionId: options.ownerSessionId,
        request,
        signal,
        workspaceRoots: [...new Set([
          canonicalPath(options.cwd),
          ...registry.getSessionWritableRoots(options.ownerSessionId),
        ])],
        ...(options.requestSentinelApproval
          ? { requestSentinelApproval: options.requestSentinelApproval }
          : {}),
      });
    },
  } as ToolDefinition;
}
