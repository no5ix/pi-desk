// Who owns `/bg-tasks`, and what the app does with it.
//
// `pi-background-tasks` registers `/bg-tasks` (and `/tasks`, and its two dock shortcuts) whose
// handler opens its **task manager**: a TUI component drawn by `ctx.ui.custom`. There is nothing
// like that in a browser — the app has the same surface natively, the header's background-tasks
// card (`components/BackgroundTasksPanel.tsx`), fed by the extension's own host frames
// (`lib/background-tasks/bridges.ts`) — so the command's answer here is to open that card.
//
// The rule is only applied when the extension owns the command, read the way the composer reads
// every command (`get_commands`, `pi.getCommands()`): a prompt template named `bg-tasks` expands,
// a skill is `skill:bg-tasks`, and a command named `bg-tasks:<n>` is one of several that pi
// renamed, which pi never runs for a bare `/bg-tasks` — so the card answers it. When the extension
// is not installed at all the card has nothing to show (its numbers come from the extension's own
// activation), so the command is left alone, exactly as a `/mcp` of a session with no built-in MCP
// is left alone when the app has no section to open.
//
// No field is added to the extension API for this: the app maps a command the extension already
// registers onto the surface it already has. This module has no imports, so the browser can load
// it (the same shape as `lib/mcp-command.ts`).

/** The extension whose surface the app has. Its npm package and its git repository share the name. */
export const BG_TASKS_PACKAGE = "pi-background-tasks";

/** The command name that opens the manager (`pi.registerCommand('bg-tasks', …)`). */
export const BG_TASKS_COMMAND_NAME = "bg-tasks";

/** The fields of a command entry (`get_commands`) this module reads. */
export interface BgTasksCommandCandidate {
  name: string;
  source?: string;
  sourceInfo?: { path?: string; source?: string };
}

/**
 * Whether a command is the background-tasks extension's `/bg-tasks`.
 *
 * `sourceInfo` names where the command came from, and both installs of this extension carry its
 * package name in it: `npm:pi-background-tasks@<version>` as `source`, and a path under
 * `…/pi-background-tasks/…` for a git or local install. An older entry with no `sourceInfo` is
 * matched on the name, which is how the app reads a command list it cannot otherwise attribute.
 */
export function isBgTasksExtensionCommand(command: BgTasksCommandCandidate): boolean {
  if (command.source === "prompt" || command.source === "skill") return false;
  // Several extensions registering the same name: pi names them `bg-tasks:1`, `bg-tasks:2`, … and
  // a bare `/bg-tasks` then runs no handler, so the app's own card is the only answer it can have.
  const named = command.name === BG_TASKS_COMMAND_NAME || new RegExp(`^${BG_TASKS_COMMAND_NAME}:\\d+$`).test(command.name);
  if (!named) return false;
  const path = command.sourceInfo?.path ?? "";
  const source = command.sourceInfo?.source ?? "";
  if (!path && !source) return true;
  return path.includes(BG_TASKS_PACKAGE) || source.includes(BG_TASKS_PACKAGE);
}

/**
 * Whether `/bg-tasks <taskId>` should open the app's card instead of being sent.
 *
 * The extension's manager takes an optional task id and opens on that task's row. The card opens
 * on the project's list — the task is in it, and the card is the app's own navigation — so the id
 * does not change the answer, and a subcommand of a command the app has no surface for is left to
 * the extension.
 */
export function bgTasksCommandOpensPanel(
  message: string,
  commands: readonly BgTasksCommandCandidate[],
): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith(`/${BG_TASKS_COMMAND_NAME}`)) return false;
  // `/bg-tasks-manager` is not `/bg-tasks`: the name ends at the first space, and a longer name is
  // a different command (pi looks a command up by its exact name).
  const rest = trimmed.slice(BG_TASKS_COMMAND_NAME.length + 1);
  if (rest && !/^\s/.test(rest)) return false;
  return commands.some(isBgTasksExtensionCommand);
}
