import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

const SHARED_SECTIONS = ["context_mode", "codemode"] as const;
const PROJECT_INSTRUCTIONS_SECTION = "project_instructions";

/**
 * Move the shared extension sections immediately before project instructions.
 * Pi stores named system-prompt sections in insertion order; changing that order
 * leaves their contents intact while making the provider-facing prefix reusable
 * across projects.
 */
export function orderSharedPromptSections(sections: Record<string, unknown>): void {
  const entries = Object.entries(sections);
  const shared = new Map<string, unknown>();
  for (const name of SHARED_SECTIONS) {
    const entry = entries.find(([key]) => key === name);
    if (entry) shared.set(name, entry[1]);
  }
  if (shared.size === 0) return;

  const remaining: Array<[string, unknown]> = entries.filter(([key]) => !shared.has(key));
  const projectIndex = remaining.findIndex(([key]) => key === PROJECT_INSTRUCTIONS_SECTION);
  if (projectIndex < 0) return;

  const orderedShared: Array<[string, unknown]> = SHARED_SECTIONS.flatMap((name) => (
    shared.has(name) ? [[name, shared.get(name)]] : []
  ));
  remaining.splice(projectIndex, 0, ...orderedShared);

  for (const key of Object.keys(sections)) delete sections[key];
  for (const [key, value] of remaining) sections[key] = value;
}

/** Run last in the extension list, after Code mode and Context Mode add their sections. */
export function createPromptSectionOrderExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", (event) => {
      const options = Reflect.get(event as object, "systemPromptOptions");
      if (!options || typeof options !== "object") return;
      const sections = Reflect.get(options, "sections");
      if (!sections || typeof sections !== "object" || Array.isArray(sections)) return;
      orderSharedPromptSections(sections as Record<string, unknown>);
    });
  };
}
