import {
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { createSandboxedBashOperations } from "./sandbox/launch.mjs";
import {
  COMMAND_CEILING_MS,
  COMMAND_TIMEOUT_MS,
  commandTimeoutDescriptionSuffix,
  commandTimeoutParametersSchema,
  resolveEffectiveTimeoutSeconds,
} from "./command-timeout.ts";

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
  /**
   * Timeout for a command that asked for none, in ms (lib/command-timeout.ts).
   * `0` runs it with no default, pi's own behaviour.
   */
  defaultTimeoutMs?: number;
  /**
   * The longest one command may hold the run, in ms, whether the bound came from the
   * model's `timeout` or from `defaultTimeoutMs`. `0` removes the ceiling.
   */
  ceilingMs?: number;
  /** Legacy capability fallback when no complete host-owned Bash relay is supplied. */
  sessionCapability?: () => Promise<string>;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return comparableName === "PORT"
    || comparableName === "NODE_ENV"
    || comparableName.startsWith("NEXT_")
    // The browser login password guards this server; commands run on behalf of
    // a project (and the model reading their output) have no use for it.
    || comparableName === "PI_WEB_PASSWORD"
    // The retired runtime-sandbox mode variable: a stale value in the user's
    // shell must not reach shells, MCP servers, or plugins.
    || comparableName === "PI_DESK_SANDBOX";
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }
  return environment;
}

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations: suppliedLocalOperations,
    platform = process.platform,
    defaultTimeoutMs = COMMAND_TIMEOUT_MS,
    ceilingMs = COMMAND_CEILING_MS,
  } = options;
  const localOperations = suppliedLocalOperations ?? (
    // A session sandbox capability routes the shell through the trusted launcher
    // under the owning session's Seatbelt profile. No capability means the
    // unsandboxed runtime's own shell, exactly pi's local bash operations.
    options.sessionCapability
      ? createSandboxedBashOperations(options.shellPath, options.sessionCapability)
      : createLocalBashOperations({ shellPath: options.shellPath })
  );

  return {
    async exec(command, cwd, executionOptions) {
      const environment = withAgentBinDirectory(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        agentBinDir,
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      // pi's shell tool has no default timeout, so a command that never returns holds
      // the whole run (lib/command-timeout.ts). The default goes *into* the spawn: pi
      // then kills the process tree at the deadline, which a promise-side timer alone
      // cannot do — it would abandon a live child and orphan it. The ceiling goes into
      // the same spawn for the same reason: a bound the spawn does not enforce is a
      // bound the command is free to ignore.
      const effectiveTimeoutSeconds = resolveEffectiveTimeoutSeconds(timeout, defaultTimeoutMs, ceilingMs);
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        // Keep the complete BashOperations options shape explicit. The SDK's
        // inferred local-operation overload requires the signal key even when
        // its value is undefined; spreading an optional property does not satisfy it.
        signal,
        timeout: effectiveTimeoutSeconds,
        env: environment,
        // Callers finalize their output once the command is released; a
        // survivor must not append to it afterwards.
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      // Pi rejects any other timeout before it starts the command.
      const timeoutMs = effectiveTimeoutSeconds === undefined
        ? undefined
        : effectiveTimeoutSeconds * 1000;
      if (!signal && timeoutMs === undefined) return execution;

      // On Stop or a timeout, pi kills the shell's process tree but then keeps
      // reading until every inherited stdout/stderr handle falls idle. A
      // descendant the kill cannot reach (its own session on POSIX, an orphan
      // `taskkill /T` misses on Windows) can keep writing and hold the tool
      // call, and with it Stop and any steering, until the script ends on its
      // own (#647). The errors are pi's own, so the bash tool reports them as
      // "Command aborted" and "Command timed out".
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          const timer = setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS));
          // A command whose spawn never settles must not keep a quitting process alive:
          // the bound is a safety net for a live server, not a reason to stay up.
          timer.unref?.();
          timers.push(timer);
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined && effectiveTimeoutSeconds !== undefined) {
          // The seconds pi's own message names: the model's number when it gave one,
          // the default otherwise, so "Command timed out after N seconds" is the truth.
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${effectiveTimeoutSeconds}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/**
 * The operations for one shell path, reused until the path changes: pi
 * remembers the shell it found per operations object, so rebuilding it per
 * command would lose the cache on Windows. A prefix change does not go
 * through here — it is read per execution, from the definition.
 */
export function cachedShellOperations(create: (path: string | undefined) => BashOperations) {
  let cached: { path: string | undefined; operations: BashOperations } | undefined;
  return (path: string | undefined): BashOperations => {
    if (!cached || cached.path !== path) cached = { path, operations: create(path) };
    return cached.operations;
  };
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
  /** Host-owned session access; operations can enforce Sentinel approval and trusted launch. */
  sessionExecution?: {
    getCapability(): Promise<string>;
    /** Complete host-owned Bash relay, including Sentinel authorization. */
    operations?: (shellPath: string | undefined) => BashOperations;
  };
  /** Timeout for a command that asked for none, in ms; `0` leaves pi's no-default behaviour. */
  defaultTimeoutMs?: number;
  /** The longest one command may hold the run, in ms; `0` removes the ceiling. */
  ceilingMs?: number;
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const displayDefinition = createBashToolDefinition(options.cwd);
      // Kept across commands: on Windows pi remembers the shell it found per operations object.
      const shellOperations = cachedShellOperations((path) => options.sessionExecution?.operations
        ? options.sessionExecution.operations(path)
        : createProjectCommandBashOperations({
            shellPath: path,
            sessionCapability: options.sessionExecution?.getCapability,
            defaultTimeoutMs: options.defaultTimeoutMs ?? COMMAND_TIMEOUT_MS,
            ceilingMs: options.ceilingMs ?? COMMAND_CEILING_MS,
          }));
      const defaultTimeoutMs = options.defaultTimeoutMs ?? COMMAND_TIMEOUT_MS;
      const ceilingMs = options.ceilingMs ?? COMMAND_CEILING_MS;
      pi.registerTool({
        ...displayDefinition,
        // pi's schema says "no default timeout", and the operations below impose one. The
        // parameter description is the model's whole contract about timeouts, so it is
        // restated here: a model that reads a default asks for more time for a long build.
        description: `${displayDefinition.description.split("Optionally provide a timeout in seconds.")[0].trimEnd()}${commandTimeoutDescriptionSuffix(defaultTimeoutMs, ceilingMs)}`.trim(),
        parameters: commandTimeoutParametersSchema(defaultTimeoutMs, ceilingMs),
        // This stands in for pi's built-in bash, so like it, it is active only when named:
        // by `defaultTools` (pi's default list names it), a preset or `set_tools`. Otherwise
        // pi turns it on at every start and reload, as it does any extension tool, whatever
        // `defaultTools` leaves out (#1235).
        //
        // Registration, not activation, is what makes pi-desk own shell execution: pi's tool
        // registry is keyed by name and extension tools are written over the built-ins, so in
        // every session that registers this tool the implementation behind `bash` is this one,
        // and pi's built-in — which imposes no default and reads no ceiling — cannot execute a
        // command. That is why every branch that can run a shell registers it (the project
        // session, a chat with a folder, a subagent session and its child sessions); a side
        // chat goes through the project branch. `defaultActive` stays false so a preset that
        // left `bash` out — PRESET_NONE, read-only, a locked chat's policy — does not gain a
        // shell tool it was asked not to have.
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createBashToolDefinition(options.cwd, {
            commandPrefix: options.settings.getShellCommandPrefix(),
            operations: shellOperations(options.settings.getShellPath()),
          });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

export function preferUserBashExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === HOST_EXTENSION_PATH);
  if (hostExtensionIndex < 0) return base;

  const userBashOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has("bash"));
  if (!userBashOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === HOST_EXTENSION_PATH
      && error.error === `Tool "bash" conflicts with ${userBashOwner.path}`
    )),
  };
}
