export interface SubagentPromptPlan {
  chatOnly: boolean;
  appendSystemPrompt: string[];
  delegatedTask: string;
  exactSystemPrompt?: string;
}

export function buildSubagentPromptPlan(options: {
  profileSystemPrompt: string;
  tools: readonly string[];
  loadSkills?: boolean;
  loadExtensions?: boolean;
  promptMode?: "replace" | "append";
  task: string;
  inheritedParentContext?: string;
}): SubagentPromptPlan {
  const chatOnly = options.tools.length === 0 && !options.loadSkills && !options.loadExtensions;
  const replacePrompt = options.promptMode === "replace";
  const appendSystemPrompt = [options.profileSystemPrompt];
  if (options.inheritedParentContext && !chatOnly) {
    appendSystemPrompt.push(options.inheritedParentContext);
  }
  return {
    chatOnly,
    appendSystemPrompt,
    delegatedTask: options.inheritedParentContext && chatOnly
      ? `${options.task}\n\n${options.inheritedParentContext}`
      : options.task,
    ...(chatOnly || replacePrompt ? { exactSystemPrompt: options.profileSystemPrompt } : {}),
  };
}

/**
 * Prompt resource-loader options for a child, shared by spawn and reopen so the two can never
 * disagree about what the child was built with. Append-mode children assemble Pi's prompt and
 * discover the project's context files (AGENTS.md / CLAUDE.md, global, ancestor and cwd) from their
 * own cwd — a child told to work on a task needs the repository's rules, and a worktree-isolated
 * child discovers the rules of *its* checkout, the folder its tools run in.
 *
 * Chat-only and `prompt_mode: replace` children carry an `exactSystemPrompt` and load no context
 * files (ADR 0002): their prompt is the whole prompt, and a replace-mode profile that pulled in the
 * project's instructions would no longer be the prompt its author wrote.
 *
 * `appendSystemPrompt` is passed to the loader, so the loader's own discovery of `APPEND_SYSTEM.md`
 * stays suppressed — the profile's text is the append, not whatever file the folder happens to hold.
 */
export function subagentPromptLoaderOptions(options: {
  appendSystemPrompt: readonly string[];
  exactSystemPrompt?: string;
}) {
  const exact = options.exactSystemPrompt !== undefined;
  return {
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: exact,
    ...(exact
      ? {
          systemPrompt: " ",
          systemPromptOverride: () => undefined,
        }
      : {}),
    appendSystemPrompt: [...options.appendSystemPrompt],
  };
}
