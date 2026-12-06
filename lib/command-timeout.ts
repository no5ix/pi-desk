import { Type } from "typebox";

/**
 * Command timeouts.
 *
 * pi's shell tool has no default: `timeout` is optional and, left out, the command runs
 * until it exits or the user presses Stop. That is right for the TUI, where a person is
 * watching a terminal. It is not right here, because this app shows the run in a chat
 * window and the shell command sits *inside* an agent run: a command that never returns
 * (a test runner that waits on a server it started itself, a browser it forgot to close,
 * a `watch` mode) leaves the model request that spawned it outstanding, the session
 * running, the composer locked, and the window reading "Running command…". Measured in a
 * real session: one `node e2e/…` that hung and was never stopped occupied the run for
 * 7849 seconds. Nothing downstream can recover from that — the SDK is right to report
 * itself busy, and the client is right to believe it.
 *
 * So the fork's shell tool names a default, in the parameter description the model reads,
 * and the operations that run the command apply it when the model leaves `timeout` out.
 * The model's own timeout wins over the default, up to a ceiling.
 *
 * The ceiling is not decoration. pi validates `timeout` only against Node's own timer
 * limit — 2,147,483 seconds, about 24.8 days — so a model that writes `timeout: 86400`
 * for a probe it expects to finish in seconds books a day of the run, and nothing below
 * this layer can take it back. Measured in a real session: one `bash` call whose command
 * ended in a compiled GUI binary never returned; it had asked for no timeout, the
 * installation's default had been switched off, and the run sat in the `tool` phase for
 * 7h41m with the process tree of the command alive under the runtime the whole time
 * (`phase: "tool"`, `noProgressMs` climbing, no `toolResult` entry ever written). A
 * command that can outlive the ceiling is a command that can hold the app, so the ceiling
 * is the part of this contract a `timeout` argument cannot opt out of — and a command the
 * wrapper sees as unbounded is watched from outside the tool implementation, in
 * lib/agent-run-liveness.ts, because a user extension that owns the `bash` tool name
 * replaces this one entirely (preferUserBashExtension) and would carry no bound at all.
 */

/** 30 minutes: long enough for a real build, test suite, or e2e run; short of a hung day. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60_000;

/**
 * 60 minutes: the longest one command may hold a run, whether the bound came from the
 * model's `timeout` or from the installation's default. A build, a test suite and an e2e
 * run all finish inside it; nothing that is meant to finish needs more.
 */
export const DEFAULT_COMMAND_CEILING_MS = 60 * 60_000;

/** Node's timer ceiling; a delay over it fires immediately, so it is treated as unset. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Resolves `PI_WEB_COMMAND_TIMEOUT_MS`: unset/blank is the 30-minute default, `0` runs
 * commands with no default timeout (pi's own behaviour), and positive values are used as
 * given. Out-of-range values fall back to the default with a warning.
 */
export function resolveCommandTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_COMMAND_TIMEOUT_MS,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return DEFAULT_COMMAND_TIMEOUT_MS;
  const parsed = Number(rawValue);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMER_DELAY_MS) return Math.floor(parsed);
  console.warn(`[pi-web] invalid PI_WEB_COMMAND_TIMEOUT_MS "${rawValue}", falling back to 30 minutes`);
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

/** Resolved once, like the idle timeout: the tool schema and the runner must agree. */
export const COMMAND_TIMEOUT_MS = resolveCommandTimeoutMs();

/**
 * Resolves `PI_WEB_COMMAND_CEILING_MS`: unset/blank is the 60-minute ceiling, `0` removes
 * the ceiling (a command may then run as long as the model asked, pi's own behaviour), and
 * positive values are used as given. Out-of-range values fall back to the ceiling.
 */
export function resolveCommandCeilingMs(
  rawValue: string | undefined = process.env.PI_WEB_COMMAND_CEILING_MS,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return DEFAULT_COMMAND_CEILING_MS;
  const parsed = Number(rawValue);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMER_DELAY_MS) return Math.floor(parsed);
  console.warn(`[pi-web] invalid PI_WEB_COMMAND_CEILING_MS "${rawValue}", falling back to 60 minutes`);
  return DEFAULT_COMMAND_CEILING_MS;
}

/** Resolved once, for the same reason as `COMMAND_TIMEOUT_MS`. */
export const COMMAND_CEILING_MS = resolveCommandCeilingMs();

/** Seconds, as the shell tool's `timeout` parameter counts, or undefined for "no timeout". */
export function commandTimeoutSeconds(timeoutMs: number): number | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  return Math.max(1, Math.round(timeoutMs / 1000));
}

/**
 * The `timeout` a command runs with: the model's, when it gave one (pi validates it),
 * otherwise the installation's default, and never more than the ceiling. `undefined` is
 * genuinely unbounded — the default is off, the ceiling is off, and the model asked for
 * nothing — which is exactly the state the wrapper's watch of an unbounded command exists
 * for (lib/agent-run-liveness.ts).
 */
export function resolveEffectiveTimeoutSeconds(
  requestedTimeout: unknown,
  defaultMs: number = COMMAND_TIMEOUT_MS,
  ceilingMs: number = COMMAND_CEILING_MS,
): number | undefined {
  const requested = typeof requestedTimeout === "number" && Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? requestedTimeout
    : undefined;
  const seconds = requested ?? commandTimeoutSeconds(defaultMs);
  if (seconds === undefined) return undefined;
  const ceilingSeconds = commandTimeoutSeconds(ceilingMs);
  return ceilingSeconds === undefined ? seconds : Math.min(seconds, ceilingSeconds);
}

/**
 * The shell tool's `timeout` argument for a command that will be run through these
 * operations: what the model asked for, what the installation's default and ceiling
 * reduce it to, or `undefined` when the command will run unbounded. `args` is the raw
 * `tool_execution_start` argument list, so a caller that never sees the tool
 * implementation can still answer the only question that matters: **is this command
 * bounded at all?**
 */
export function shellCommandTimeoutSeconds(
  args: unknown,
  defaultMs: number = COMMAND_TIMEOUT_MS,
  ceilingMs: number = COMMAND_CEILING_MS,
): number | undefined {
  const requested = args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>).timeout
    : undefined;
  return resolveEffectiveTimeoutSeconds(requested, defaultMs, ceilingMs);
}

/**
 * The tool names that run a shell command: pi's built-ins and the replacements this fork
 * registers for them. The list exists so the bound on a command can be answered from the
 * **tool call's arguments**, by a caller that never sees the tool implementation — the
 * only way to know that a user extension owning the `bash` name, or pi's own built-in, is
 * running a command that nothing will ever stop.
 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "sh",
  "powershell",
  "pwsh",
]);

/**
 * Will something stop this tool call's command? `undefined` for a tool that is not a shell
 * (the question does not apply), `true` when the call's own arguments carry a real timeout,
 * and `false` when the command runs with no bound at all — the state the wrapper's
 * unbounded-command rule exists for (lib/agent-run-liveness.ts).
 *
 * The answer comes from the **arguments alone**, and that is the whole point. The
 * installation's default (`defaultMs`) is a bound this layer cannot see: it goes into the
 * spawn of the operations pi-desk constructs (`createProjectCommandBashOperations`), and
 * three other shell tools exist — pi's built-in, whose schema says "optional, no default
 * timeout" and imposes none; a user extension that owns the `bash` name (the fork's rule,
 * `preferUserBashExtension`); and any future replacement. Crediting the app's default to
 * those tools is what let a command that nothing bounds be reported as bounded, and the one
 * rule that could end the run stood down. A tool that imposes its own default and reaches
 * this rule with a `timeout` argument is answered correctly; a tool that imposes one and
 * passes no argument is reported unbounded, and its own default ends the command long
 * before this rule's threshold, so the rule never fires on it.
 */
export function shellToolCallHasBound(
  toolName: string,
  args: unknown,
): boolean | undefined {
  if (!SHELL_TOOL_NAMES.has(toolName)) return undefined;
  return shellCommandTimeoutSeconds(args, 0, 0) !== undefined;
}

/** The line the model reads for the `timeout` parameter, naming the default that applies. */
export function commandTimeoutParameterDescription(
  defaultMs: number = COMMAND_TIMEOUT_MS,
  ceilingMs: number = COMMAND_CEILING_MS,
): string {
  const seconds = commandTimeoutSeconds(defaultMs);
  const ceiling = commandTimeoutSeconds(ceilingMs);
  const limit = ceiling === undefined
    ? ""
    : ` No command runs longer than ${ceiling} seconds.`;
  if (seconds === undefined) return `Timeout in seconds (optional, no default timeout).${limit}`.trim();
  return `Timeout in seconds. A command with no timeout is stopped after ${seconds} seconds; pass a larger value for a build, test suite, or long-running server.${limit}`;
}

/**
 * The shell tool's parameters, with the timeout described the way this installation
 * enforces it. pi's own schema says "no default timeout", and a model that believes it
 * never passes one — the description is the whole contract with the model.
 */
export function commandTimeoutParametersSchema(
  defaultMs: number = COMMAND_TIMEOUT_MS,
  ceilingMs: number = COMMAND_CEILING_MS,
) {
  return Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(Type.Number({ description: commandTimeoutParameterDescription(defaultMs, ceilingMs) })),
  });
}

/** The tool description's closing sentence, so the default is stated where the model reads it. */
export function commandTimeoutDescriptionSuffix(
  defaultMs: number = COMMAND_TIMEOUT_MS,
  ceilingMs: number = COMMAND_CEILING_MS,
): string {
  const seconds = commandTimeoutSeconds(defaultMs);
  const ceiling = commandTimeoutSeconds(ceilingMs);
  const limit = ceiling === undefined ? "" : ` No command runs longer than ${ceiling} seconds.`;
  if (seconds === undefined) return ` Optionally provide a timeout in seconds.${limit}`.trimStart();
  return ` Provide a timeout in seconds for long work; commands without one are stopped after ${seconds} seconds.${limit}`;
}
