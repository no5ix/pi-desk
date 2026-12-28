import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

const SHARED_SECTIONS = ["context_mode", "codemode"] as const;
const PROJECT_INSTRUCTIONS_SECTION = "project_instructions";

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
  const projectIndex = remaining.findIndex(([key]) => key === PROJECT_INSTRUCTIONS_SECTION);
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
