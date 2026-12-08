import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { buildSubagentPromptPlan, subagentPromptLoaderOptions } = await createJiti(import.meta.url).import("./subagent-prompt.ts");

test("a tool-free subagent uses only its profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Review carefully.",
    tools: [],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, true);
  assert.equal(plan.exactSystemPrompt, "Review carefully.");
  assert.deepEqual(plan.appendSystemPrompt, ["Review carefully."]);
  assert.equal(plan.delegatedTask, "Inspect the parser.\n\nParent context");
});

test("a tool-enabled subagent retains inherited context in its appended system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Explore carefully.",
    tools: ["read"],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, false);
  assert.equal(plan.exactSystemPrompt, undefined);
  assert.deepEqual(plan.appendSystemPrompt, ["Explore carefully.", "Parent context"]);
  assert.equal(plan.delegatedTask, "Inspect the parser.");
});

test("a resource-enabled tool-free subagent keeps the normal system prompt pipeline", () => {
  for (const resources of [
    { loadSkills: true, loadExtensions: false },
    { loadSkills: false, loadExtensions: true },
  ]) {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "Use loaded resources.",
      tools: [],
      ...resources,
      task: "Inspect the parser.",
      inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, false);
    assert.equal(plan.exactSystemPrompt, undefined);
    assert.deepEqual(plan.appendSystemPrompt, ["Use loaded resources.", "Parent context"]);
    assert.equal(plan.delegatedTask, "Inspect the parser.");
  }
});

test("replace prompt mode makes the profile body the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Only these instructions.",
    tools: ["read"],
    promptMode: "replace",
    task: "Inspect the parser.",
  });
  assert.equal(plan.exactSystemPrompt, "Only these instructions.");
  assert.equal(plan.delegatedTask, "Inspect the parser.");
});

test("an append-mode child discovers the project's context files (#1849)", () => {
  const options = subagentPromptLoaderOptions({ appendSystemPrompt: ["Explore carefully."] });
  // Pi's own prompt is assembled, so the child reads AGENTS.md / CLAUDE.md as a normal session does.
  assert.equal(options.noContextFiles, false);
  assert.equal(options.systemPrompt, undefined);
  assert.equal(options.systemPromptOverride, undefined);
  assert.deepEqual(options.appendSystemPrompt, ["Explore carefully."]);
  assert.equal(options.noPromptTemplates, true);
  assert.equal(options.noThemes, true);
});

test("an exact-prompt child loads no context files and assembles no Pi prompt (#1849)", () => {
  for (const exact of ["", "Only these instructions."]) {
    const options = subagentPromptLoaderOptions({ appendSystemPrompt: ["Profile body"], exactSystemPrompt: exact });
    assert.equal(options.noContextFiles, true, `an exact prompt (${JSON.stringify(exact)}) loads no context files`);
    // The loader's discovery is switched off, so nothing is appended to a prompt that is the whole prompt.
    assert.equal(options.systemPrompt, " ");
    assert.equal(typeof options.systemPromptOverride, "function");
    assert.equal(options.systemPromptOverride(), undefined);
  }
});

test("the loader options copy the appended text, so a caller's array is never the loader's", () => {
  const append = ["One", "Two"];
  const options = subagentPromptLoaderOptions({ appendSystemPrompt: append });
  append.push("Three");
  assert.deepEqual(options.appendSystemPrompt, ["One", "Two"]);
});
