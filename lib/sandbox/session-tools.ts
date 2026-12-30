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
//  - read/grep/find/ls run inside the owning session executor. write/edit also
//    use that path for permitted roots. With Sentinel enabled, external targets
//    are reviewed before the original host file tool runs; without it, they stay
//    in the executor; the unsandboxed API gateway provides explicit host access.
//  - Routing and authorization are bound to the trusted owner session id. Tool
//    arguments cannot select an executor, and missing session context fails closed.
import { lstatSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type AgentToolUpdateCallback,
  type BashOperations,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";
import { createProjectCommandBashOperations } from "../project-command-env.ts";
import { COMMAND_CEILING_MS, COMMAND_TIMEOUT_MS } from "../command-timeout.ts";
import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";
import { authorizeSentinelCommand, requestSentinelAuthorization } from "./sentinel-command-authorization.mjs";
import { canonicalPath, isPathInside, SENSITIVE_READ_DENY, writePermissionReason } from "./core.mjs";
import { SANDBOX_FIRST_EXECUTION_GUIDANCE } from "./execution-guidance.ts";

export const SESSION_SANDBOX_TOOL_NAMES = ["read", "write", "edit", "grep", "find", "ls", "bash"] as const;
export type SessionSandboxToolName = (typeof SESSION_SANDBOX_TOOL_NAMES)[number];

export type SessionSandboxToolDeps = {
  /** The worker session whose executor performs this session's operations. For a
   *  worker it is its own id; for a subagent and for the supervisor's evaluator it
   *  is the owning worker's id - host code, never a model argument. */
  ownerSessionId: string;
  cwd: string;
  /** Trusted runtime callback; when absent, flagged commands stay inside Seatbelt and external file mutations fail through the executor. */
  requestSentinelApproval?: (request: {
    command: string;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    analysis: ReturnType<typeof analyzeBashCommand> | { complete: boolean; reasons: string[]; paths: string[] };
    signal?: AbortSignal;
    operation?: { kind: "file.write"; path: string; content: string } | { kind: "file.edit"; path: string; edits: unknown[] };
    executionBoundary?: "unsandboxed-approved" | "host-approved-file-operation" | "host-approved-background-task";
  }) => Promise<{ decision: "approve" | "deny"; reason?: string; requestId: string }>;
  names?: readonly SessionSandboxToolName[];
  readOptions?: { autoResizeImages?: boolean };
  bashOptions?: { commandPrefix?: string | undefined; shellPath?: string | undefined };
  /** Live read of the session's current model, for the read tool's image rules. */
  getModel?: () => { id: string; input: string[]; inputLimits?: { images?: { resize?: Record<string, unknown> } } } | undefined;
};

/** Resolve a file mutation target through existing symlinks before deciding its boundary. */
function canonicalMutationTarget(rawPath: unknown, cwd: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.includes("\0")) throw new Error("file mutation requires a valid path");
  const absolute = path.resolve(cwd, rawPath);
  let stat: Stats | undefined;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw new Error("cannot safely resolve file mutation target: " + String(error));
    }
  }
  if (stat?.isSymbolicLink()) {
    try { return realpathSync(absolute); }
    catch { throw new Error("refusing to mutate through a broken or unresolved symbolic link"); }
  }
  return canonicalPath(absolute);
}

/** Keep host-side approval from overriding hard-denied paths or another session's workspace. */
function assertHostFileMutationMayBeReviewed(
  registry: ReturnType<typeof getSessionExecutorRegistry>,
  ownerSessionId: string,
  targetPath: string,
  options: { allowOwnerWritableRoots?: boolean } = {},
): void {
  // macOS volumes are commonly case-insensitive. Keep the host-side hard-deny
  // policy aligned with the filesystem rather than relying on case-sensitive
  // regexes used by the diagnostic mirror.
  const lowerTargetPath = targetPath.toLowerCase();
  if (/(^|\/)\.env(?:\.[-a-z0-9_]+)?$/.test(lowerTargetPath)
    || /\.(?:pem|key)$/.test(lowerTargetPath)) {
    throw new Error("file mutation is blocked: sensitive filename pattern");
  }
  // A hard link can name the same inode through an otherwise harmless path.
  // Never let an external host write mutate a credential file through an alias.
  let targetStat: Stats | undefined;
  try {
    targetStat = lstatSync(targetPath);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw new Error("cannot safely inspect file mutation target: " + String(error));
    }
  }
  if (targetStat?.isFile() && targetStat.nlink > 1) {
    throw new Error("file mutation is blocked: hard-linked files are not eligible for Sentinel override");
  }
  const foreignRoots = registry.foreignRootsFor(ownerSessionId);
  if (foreignRoots.some((root: string) => isPathInside(root, targetPath))) throw new Error("file mutation targets another live session's workspace; Sentinel cannot override session ownership");
  const agentDir = canonicalPath(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));
  if (isPathInside(agentDir, targetPath)) throw new Error("file mutations inside the Pi agent data directory are not eligible for Sentinel override");
  for (const protectedRoot of SENSITIVE_READ_DENY) {
    if (isPathInside(canonicalPath(protectedRoot), targetPath)) throw new Error("file mutation targets a protected credential store");
  }
  if (targetPath.split(path.sep).some((part) => part.toLowerCase() === ".git")) throw new Error("Git metadata is not eligible for Sentinel override");
  const roots = registry.getSessionWritableRoots(ownerSessionId);
  const insideOwnerWritableRoots = roots.some((root: string) => isPathInside(root, targetPath));
  if (insideOwnerWritableRoots && !options.allowOwnerWritableRoots) {
    throw new Error("this path is writable through the session sandbox; use the ordinary write/edit tool instead");
  }
  const policyResult = writePermissionReason({ projectRoots: roots }, targetPath);
  if (policyResult !== "denied: outside the writable roots" && !(options.allowOwnerWritableRoots && policyResult === "allowed")) {
    throw new Error(policyResult.replace(/^denied: /, "file mutation is blocked: "));
  }
}

/** Run Pi's original write/edit implementation in the trusted host only after exact Sentinel approval. */
async function runSentinelApprovedFileMutation(deps: SessionSandboxToolDeps, toolName: "write" | "edit", toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<{ content: unknown[]; details?: unknown; structuredContent?: unknown; isError?: boolean }> {
  const registry = getSessionExecutorRegistry();
  const ownerRecord = registry.getSession(deps.ownerSessionId);
  if (!ownerRecord) {
    throw new Error("no sandbox session context for this file mutation (fail closed: nothing ran)");
  }
  const targetPath = canonicalMutationTarget(params.path, deps.cwd);
  assertHostFileMutationMayBeReviewed(registry, deps.ownerSessionId, targetPath);
  const operation = toolName === "write"
    ? (() => {
        if (typeof params.content !== "string") throw new Error("write requires string content");
        return { kind: "file.write" as const, path: targetPath, content: params.content };
      })()
    : (() => {
        if (!Array.isArray(params.edits)) throw new Error("edit requires an edits array");
        return { kind: "file.edit" as const, path: targetPath, edits: params.edits };
      })();
  // Snapshot the exact JSON-shaped operation before the asynchronous review. The same
  // immutable payload must be both reviewed and executed; never let a mutable tool
  // argument change while Sentinel is queued or evaluating it.
  const approvedOperation = JSON.parse(JSON.stringify(operation)) as typeof operation;
  const authorization = await requestSentinelAuthorization({
    requestSentinelApproval: deps.requestSentinelApproval,
    signal,
    requireApprovalWhenMissing: true,
    missingMessage: "Sentinel approval is required for this external file mutation, but no Sentinel evaluator is available; nothing was executed",
    deniedMessage: "Sentinel denied this file mutation; nothing was executed",
    request: {
      command: `Pi Desk structured ${approvedOperation.kind} operation`,
      cwd: deps.cwd,
      analysis: { complete: true, reasons: [`structured ${approvedOperation.kind} operation outside the owning session's writable roots`], paths: [targetPath] },
      operation: approvedOperation,
      executionBoundary: "host-approved-file-operation",
    },
  });
  if (authorization.cancelled) throw new Error("Sentinel file-operation permission request was cancelled");
  const verdict = authorization.approval;
  if (!verdict) throw new Error("Sentinel did not return an approval for this file mutation");

  // Sentinel review is asynchronous. The owning session may have exited or its
  // registry entry may have been replaced while the reviewer was deciding. Do
  // not let an old approval authorize a write on behalf of a new session.
  if (registry.getSession(deps.ownerSessionId) !== ownerRecord) {
    throw new Error("the owning session changed during Sentinel review; nothing was executed");
  }
  const currentWritableRoots = registry.getSessionWritableRoots(deps.ownerSessionId);
  if (currentWritableRoots.some((root: string) => isPathInside(root, targetPath))) {
    throw new Error("file mutation target became session-writable during Sentinel review; retry through the session sandbox");
  }
  // Re-evaluate all hard-deny and cross-session ownership rules after the
  // await, not just the symlink target. Session roots can change during review.
  assertHostFileMutationMayBeReviewed(registry, deps.ownerSessionId, targetPath);
  if (canonicalMutationTarget(targetPath, deps.cwd) !== targetPath) {
    throw new Error("file mutation target changed while Sentinel was reviewing it; nothing was executed");
  }
  const hostTool = toolName === "write" ? createWriteToolDefinition(deps.cwd) : createEditToolDefinition(deps.cwd);
  // Do not forward unreviewed fields from the original tool arguments. These
  // are the complete parameter sets Sentinel evaluated, not merely overrides.
  const approvedParams = approvedOperation.kind === "file.write"
    ? { path: targetPath, content: approvedOperation.content }
    : { path: targetPath, edits: approvedOperation.edits };
  const result = await hostTool.execute(toolCallId, approvedParams as never, signal, undefined, { cwd: deps.cwd } as never);
  return {
    content: result.content ?? [],
    details: result.details,
    structuredContent: (result as { structuredContent?: unknown }).structuredContent,
    isError: (result as { isError?: boolean }).isError,
  };
}

/** The only fs-tool relay: forward the whole tool call to the owning executor. */
function relayToolCall(
  deps: SessionSandboxToolDeps,
  toolName: Exclude<SessionSandboxToolName, "bash">,
) {
  return async function execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<{ content: unknown[]; details?: unknown; structuredContent?: unknown; isError?: boolean }> {
    const registry = getSessionExecutorRegistry();
    if (signal?.aborted) throw new Error("aborted");
    if (toolName === "write" || toolName === "edit") {
      const targetPath = canonicalMutationTarget(params.path, deps.cwd);
      const writableRoots = registry.getSessionWritableRoots(deps.ownerSessionId);
      if (!writableRoots.some((root: string) => isPathInside(root, targetPath)) && deps.requestSentinelApproval) {
        return runSentinelApprovedFileMutation(deps, toolName, toolCallId, params, signal);
      }
    }
    const opts = toolName === "read"
      ? {
          autoResizeImages: deps.readOptions?.autoResizeImages ?? true,
          resizeOptions: deps.getModel?.()?.inputLimits?.images?.resize,
        }
      : undefined;
    // Fail closed: no record, no executor, no sandboxed execution - and no
    // runtime-local fallback. The error text says so, because a model that sees a
    // bare failure is better informed than one that gets unsandboxed success.
    const result = (await registry.callTool(deps.ownerSessionId, toolName, params, deps.cwd, opts)) as {
      content?: unknown[];
      details?: unknown;
      structuredContent?: unknown;
      isError?: boolean;
    };
    if (toolName === "read" && Array.isArray(result.content)) {
      const model = deps.getModel?.();
      if (model && !model.input.includes("image") && result.content.some((block) => (block as { type?: string })?.type === "image")) {
        // pi's read tool marks this with the real ctx.model; the executor runs with
        // an empty ctx stub, so the display detail is applied here with the live model.
        result.details = { ...(result.details as object | undefined), imageUnsupportedByModel: model.id };
      }
    }
    return { content: result.content ?? [], details: result.details, structuredContent: result.structuredContent, isError: result.isError };
  };
}

/**
 * bash keeps pi's execute() in the runtime (truncation, the full-output file,
 * PI_* environment, onUpdate streaming, and cancellation). Ordinary commands
 * spawn in the owning session executor. When Sentinel is enabled, an approved
 * command can use the trusted host launcher; with Sentinel disabled, analyzer-
 * flagged commands still go through the executor and remain subject to Seatbelt.
 * The project command wrapper owns environment sanitization and timeouts.
 */
export function createRelayBashOperations(deps: SessionSandboxToolDeps): BashOperations {
  const sessionSpawn: BashOperations = {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      const registry = getSessionExecutorRegistry();
      const ownerRecord = registry.getSession(deps.ownerSessionId);
      if (!ownerRecord) throw new Error("no sandbox session context for this Bash request (fail closed: nothing ran)");
      const writableRoots = registry.getSessionWritableRoots(deps.ownerSessionId);
      const rootSnapshot = JSON.stringify(writableRoots.map((root: string) => path.resolve(root)).sort());
      const review = await authorizeSentinelCommand({
        command,
        cwd,
        env,
        signal,
        workspaceRoots: writableRoots,
        requestSentinelApproval: deps.requestSentinelApproval,
      });
      if (review.cancelled) throw new Error("Sentinel permission request was cancelled");
      if (registry.getSession(deps.ownerSessionId) !== ownerRecord) {
        throw new Error("the owning session changed during Sentinel review; refusing Bash execution");
      }
      const currentRootSnapshot = JSON.stringify(
        registry.getSessionWritableRoots(deps.ownerSessionId).map((root: string) => path.resolve(root)).sort(),
      );
      if (currentRootSnapshot !== rootSnapshot) {
        throw new Error("the owning session writable roots changed during Sentinel review; refusing Bash execution");
      }
      if (review.approval) {
        const result = await registry.runApprovedBash(deps.ownerSessionId, {
          command,
          cwd,
          env,
          timeout,
          onData,
          signal,
          shellPath: deps.bashOptions?.shellPath,
          requestId: review.approval.requestId,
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
    definitions.push({
      ...base,
      description: `${base.description ?? ""}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`,
      execute: relayToolCall(deps, toolName) as ToolDefinition["execute"],
    });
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
          description: `${bash.description}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}\nPi Desk security boundary: ordinary commands run only inside this session's Seatbelt sandbox. ${deps.requestSentinelApproval
            ? "Commands flagged for review are sent to the owning session's Sentinel; a denial means nothing ran and must not be retried through another tool."
            : "If an operation genuinely requires host access, deliberately use run_unsandboxed with the corresponding registered API. Do not silently retry a sandboxed operation through another shell or background runner."} Never claim that a denied or failed operation changed a file. Keep ordinary project work on the sandboxed tools and use host capabilities only for the specific operation that needs host access.`,
        } as unknown as ToolDefinition);
        break;
      }
    }
  }
  return definitions;
}

/** Built-in unsandboxed APIs. These are invoked only through run_unsandboxed. */
export function createUnsandboxedBuiltinApiDefinitions(deps: {
  ownerSessionId: string;
  cwd: string;
  bashOptions?: { commandPrefix?: string; shellPath?: string };
  requestSentinelApproval?: (request: {
    command: string;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    analysis: { complete: boolean; reasons: string[]; paths: string[] };
    signal?: AbortSignal;
    operation?: { kind: "file.write"; path: string; content: string } | { kind: "file.edit"; path: string; edits: unknown[] };
    executionBoundary?: "unsandboxed-approved" | "host-approved-file-operation";
  }) => Promise<{ decision: "approve" | "deny"; reason?: string; requestId: string }>;
}): ToolDefinition[] {
  const hostOperations = createProjectCommandBashOperations({ shellPath: deps.bashOptions?.shellPath });
  const guardedHostOperations: BashOperations = deps.requestSentinelApproval
    ? {
        ...hostOperations,
        async exec(command, cwd, executionOptions) {
          const registry = getSessionExecutorRegistry();
          const ownerRecord = registry.getSession(deps.ownerSessionId);
          if (!ownerRecord) {
            throw new Error("the owning session is unavailable; refusing host command execution");
          }
          const writableRoots = registry.getSessionWritableRoots(deps.ownerSessionId);
          const rootSnapshot = JSON.stringify(writableRoots.map((root: string) => path.resolve(root)).sort());
          const review = await authorizeSentinelCommand({
            command,
            cwd,
            env: executionOptions.env,
            signal: executionOptions.signal,
            workspaceRoots: writableRoots,
            requestSentinelApproval: deps.requestSentinelApproval,
            executionBoundary: "unsandboxed-approved",
          });
          if (review.cancelled) throw new Error("Sentinel host-command review was cancelled");
          if (registry.getSession(deps.ownerSessionId) !== ownerRecord) {
            throw new Error("the owning session changed during Sentinel review; refusing host command execution");
          }
          const currentRootSnapshot = JSON.stringify(
            registry.getSessionWritableRoots(deps.ownerSessionId).map((root: string) => path.resolve(root)).sort(),
          );
          if (currentRootSnapshot !== rootSnapshot) {
            throw new Error("the owning session writable roots changed during Sentinel review; refusing host command execution");
          }
          return hostOperations.exec(command, cwd, executionOptions);
        },
      }
    : hostOperations;
  const hostBash = createBashToolDefinition(deps.cwd, {
    commandPrefix: deps.bashOptions?.commandPrefix,
    shellPath: deps.bashOptions?.shellPath,
    operations: guardedHostOperations,
  });
  const hostWrite = createWriteToolDefinition(deps.cwd) as unknown as ToolDefinition;
  const hostEdit = createEditToolDefinition(deps.cwd) as unknown as ToolDefinition;
  const hostFileMutation = (toolName: "write" | "edit", base: ToolDefinition): ToolDefinition => ({
    ...base,
    name: toolName,
    description: String(base.description ?? "") + "\n\nExplicit host-side file capability outside the session Seatbelt sandbox. Use only when the task explicitly requires host-side file access; this may include the owning session's project workspace. Credential stores, Pi agent data, Git metadata, hard-linked files, and another live session's workspace remain blocked.",
    execute: async (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback<unknown>, ctx?: ExtensionToolContext) => {
      if (signal?.aborted) throw new Error("aborted");
      const registry = getSessionExecutorRegistry();
      const ownerRecord = registry.getSession(deps.ownerSessionId);
      if (!ownerRecord) throw new Error("the owning session is unavailable; refusing host file mutation");
      const targetPath = canonicalMutationTarget(params.path, deps.cwd);
      // run_unsandboxed is an explicit request to cross the Seatbelt boundary.
      // It may target this session's own writable roots; only foreign sessions,
      // credential stores, Git metadata, hard links, and other hard-denied paths
      // remain excluded. The ordinary write/edit tools still use the session executor.
      assertHostFileMutationMayBeReviewed(registry, deps.ownerSessionId, targetPath, { allowOwnerWritableRoots: true });
      if (canonicalMutationTarget(targetPath, deps.cwd) !== targetPath) throw new Error("host file mutation target changed during validation; nothing was written");
      let exactParams: Record<string, unknown>;
      if (toolName === "write") {
        if (typeof params.content !== "string") throw new Error("write requires string content");
        exactParams = { path: targetPath, content: params.content };
      } else {
        if (!Array.isArray(params.edits)) throw new Error("edit requires an edits array");
        exactParams = { path: targetPath, edits: params.edits };
      }
      if (deps.requestSentinelApproval) {
        const writableRootsSnapshot = JSON.stringify(
          registry.getSessionWritableRoots(deps.ownerSessionId).map((root: string) => path.resolve(root)).sort(),
        );
        const operation = toolName === "write"
          ? { kind: "file.write" as const, path: targetPath, content: String(exactParams.content) }
          : { kind: "file.edit" as const, path: targetPath, edits: JSON.parse(JSON.stringify(exactParams.edits)) as unknown[] };
        const approvedOperation = JSON.parse(JSON.stringify(operation)) as typeof operation;
        const authorization = await requestSentinelAuthorization({
          requestSentinelApproval: deps.requestSentinelApproval,
          signal,
          requireApprovalWhenMissing: true,
          missingMessage: "Sentinel approval is required for this host file mutation; nothing was executed",
          deniedMessage: "Sentinel denied this host file mutation; nothing was executed",
          request: {
            command: `Pi Desk structured ${approvedOperation.kind} operation`,
            cwd: deps.cwd,
            analysis: {
              complete: true,
              reasons: ["explicit host-side file mutation through run_unsandboxed, outside the session Seatbelt boundary"],
              paths: [targetPath],
            },
            operation: approvedOperation,
            executionBoundary: "host-approved-file-operation",
          },
        });
        if (authorization.cancelled) throw new Error("Sentinel host file-operation review was cancelled");
        if (!authorization.approval) throw new Error("Sentinel did not approve this host file mutation");
        if (registry.getSession(deps.ownerSessionId) !== ownerRecord) {
          throw new Error("the owning session changed during Sentinel review; nothing was executed");
        }
        const currentWritableRootsSnapshot = JSON.stringify(
          registry.getSessionWritableRoots(deps.ownerSessionId).map((root: string) => path.resolve(root)).sort(),
        );
        if (currentWritableRootsSnapshot !== writableRootsSnapshot) {
          throw new Error("the owning session writable roots changed during Sentinel review; refusing host file mutation");
        }
        assertHostFileMutationMayBeReviewed(registry, deps.ownerSessionId, targetPath, { allowOwnerWritableRoots: true });
        if (canonicalMutationTarget(targetPath, deps.cwd) !== targetPath) {
          throw new Error("host file mutation target changed during Sentinel review; nothing was executed");
        }
        exactParams = approvedOperation.kind === "file.write"
          ? { path: targetPath, content: approvedOperation.content }
          : { path: targetPath, edits: approvedOperation.edits };
      }
      if (registry.getSession(deps.ownerSessionId) !== ownerRecord) throw new Error("the owning session changed; refusing host file mutation");
      return base.execute(toolCallId, exactParams as never, signal, onUpdate, ctx as never);
    },
  } as ToolDefinition);
  return [
    { ...hostBash, name: "bash", description: String(hostBash.description ?? "") + "\n\nExplicit host-side command execution outside this session's Seatbelt sandbox, using the current macOS user's permissions. This shell can access any file or resource that the user account can access; the structured write/edit path protections do not constrain shell commands. Prefer ordinary bash for project work. Use only when the task genuinely requires host access that the sandbox cannot provide. Keep the command narrow." } as ToolDefinition,
    hostFileMutation("write", hostWrite),
    hostFileMutation("edit", hostEdit),
  ];
}
