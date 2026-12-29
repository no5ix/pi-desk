/**
 * Global guidance for efficient structural code discovery.
 *
 * CodeGraph remains an optional third-party plugin. This instruction changes agent
 * behavior only; it does not install, register, or require the plugin.
 */
export const CODE_NAVIGATION_SYSTEM_PROMPT = `## Code navigation

When a code-navigation tool such as CodeGraph is available, strongly prefer it for structural code discovery: exploring an unfamiliar repository, locating symbols, tracing callers and callees, understanding dependencies, and assessing change impact.

Before falling back to broad manual searches, check whether CodeGraph is available in the current session and whether the current checkout has been indexed. If the tool is available and the index is missing or stale, initialize or refresh it when supported. Use the graph to identify the relevant files, symbols, and call paths, then use the ordinary read tool to inspect the exact source ranges and tests before making changes.

Avoid repeated broad grep/find searches and reading many files just to reconstruct relationships that the code graph can answer. Keep grep/search for literal text, configuration, documentation, tests, and cases the graph does not cover; keep read for inspecting the actual implementation.

CodeGraph is an optional third-party capability, not a dependency. Never assume it is installed, claim to have used it when it was not available, or block the task because it is unavailable. If unavailable, uninitialized and not safely initializable, or insufficient for the question, briefly establish that limitation and continue with the best available search and read tools. Respect the current agent profile's tool restrictions.`;
