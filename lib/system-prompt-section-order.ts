import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

const SHARED_SECTIONS = ["context_mode", "codemode"] as const;

/**
 * The section that carries the project instructions. The SDK builds it as `project_context`,
 * whose text opens with the `<project_instructions path="...">` block; section layouts that
 * name it `project_instructions` directly are anchored by that key too, and a custom section
 * that only carries the tag in its text is found by the tag itself.
 */
const PROJECT_INSTRUCTIONS_SECTION_KEYS = ["project_instructions", "project_context"] as const;
const PROJECT_INSTRUCTIONS_TAG = "<project_instructions";

function findProjectInstructionsIndex(entries: Array<[string, unknown]>): number {
  for (const key of PROJECT_INSTRUCTIONS_SECTION_KEYS) {
    const index = entries.findIndex(([name]) => name === key);
    if (index >= 0) return index;
  }
  return entries.findIndex(([, text]) => typeof text === "string" && text.includes(PROJECT_INSTRUCTIONS_TAG));
}

/**
 * Move the shared extension sections immediately before project instructions.
 * Returns true only when the section order actually changed.
 */
export function orderSharedPromptSections(sections: Record<string, unknown>): boolean {
  const entries = Object.entries(sections);
  const shared = new Map<string, unknown>();
  for (const name of SHARED_SECTIONS) {
    const entry = entries.find(([key]) => key === name);
    if (entry) shared.set(name, entry[1]);
  }
  if (shared.size === 0) return false;

  const remaining: Array<[string, unknown]> = entries.filter(([key]) => !shared.has(key));
  const projectIndex = findProjectInstructionsIndex(remaining);
  if (projectIndex < 0) return false;

  const orderedShared: Array<[string, unknown]> = SHARED_SECTIONS.flatMap((name) => (
    shared.has(name) ? [[name, shared.get(name)]] : []
  ));
  remaining.splice(projectIndex, 0, ...orderedShared);

  const nextKeys = remaining.map(([key]) => key);
  const currentKeys = entries.map(([key]) => key);
  if (nextKeys.every((key, index) => key === currentKeys[index])) return false;

  for (const key of Object.keys(sections)) delete sections[key];
  for (const [key, value] of remaining) sections[key] = value;
  return true;
}

/**
 * The system prompt of a transcript in provider-facing section order: every system message
 * replayed into one leading system message (the SDK's own `agent.state.systemPrompt`
 * semantics) with the shared sections moved before the project instructions. Returns null
 * when the transcript carries no system message, so the caller keeps its plain fallback:
 * the report of what the model sees (`GET /api/agent/[id]`, the effective-prompt snapshot)
 * must render the same order the request-time transform sends to the provider.
 */
export function orderedEffectiveSystemPrompt(messages: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(messages)) return null;
  const systemMessage = getCurrentSystemMessage(messages as never);
  if (!systemMessage) return null;
  if (systemMessage.sections) orderSharedPromptSections(systemMessage.sections);
  return getSystemMessageText(systemMessage);
}

/**
 * Run after all before_agent_start/context handlers have assembled the provider transcript.
 * The current system message replays every system-message patch, including the final
 * Context Mode and Code mode sections, while retaining the current tool declarations.
 */
export function createPromptSectionOrderExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("context_with_system", (event) => {
      const systemMessage = getCurrentSystemMessage(event.messages);
      if (!systemMessage?.sections || !orderSharedPromptSections(systemMessage.sections)) return;

      // Collapse the replayed system state only when its section order changed. This keeps
      // the leading system message, current tools, and all non-system transcript messages.
      return {
        messages: [
          systemMessage,
          ...event.messages.filter((message) => message.role !== "system"),
        ],
      };
    });
  };
}
