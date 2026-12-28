import Type from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { runContextModeProcess } from "./process.mjs";
import { getSessionExecutorRegistry } from "../sandbox/session-executor-registry.mjs";
import { canonicalPath } from "../sandbox/core.mjs";

/** Generic runtime API used by Context Mode's isolated worker for process execution. */
export function createContextModeHostApiDefinition(options: {
  ownerSessionId: string;
  cwd: string;
  workerSourcePath: string;
  requestSentinelApproval?: (request: any) => Promise<any>;
}): ToolDefinition {
  return {
    name: "ctx_execute_process",
    __piDeskInternalApi: true,
    __piDeskWorkerToolName: "ctx_execute",
    __piDeskAllowedWorkerSourcePath: canonicalPath(options.workerSourcePath),
    label: "Context Mode isolated process bridge",
    description: "Internal process bridge for the session-side Context Mode instance. Agent requests use the host or session ctx_execute plugin tool.",
    parameters: Type.Object({
      argv: Type.Array(Type.String(), { minItems: 1, maxItems: 256 }),
      cwd: Type.String(),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      timeoutMs: Type.Optional(Type.Number()),
      maxBytes: Type.Optional(Type.Number()),
      operation: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }, { additionalProperties: false }) as any,
    execute: async (_toolCallId: string, request: Record<string, unknown>, signal?: AbortSignal) => {
      const registry = getSessionExecutorRegistry();
      if (!registry.getSession(options.ownerSessionId)) {
        throw new Error("the Context Mode session executor is unavailable");
      }
      return runContextModeProcess({
        registry,
        sessionId: options.ownerSessionId,
        request,
        signal,
        workspaceRoot: canonicalPath(options.cwd),
        workspaceRoots: registry.getSessionWritableRoots(options.ownerSessionId),
        requestSentinelApproval: options.requestSentinelApproval,
      });
    },
  } as unknown as ToolDefinition;
}
