import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPromptSectionOrderExtension, orderSharedPromptSections } = await jiti.import("./system-prompt-section-order.ts");

function loadHandler(extension) {
  let handler;
  extension({
    on: (event, callback) => {
      assert.equal(event, "before_agent_start");
      handler = callback;
      return () => {};
    },
  });
  return () => handler;
}

test("moves Context Mode and Code mode directly before project instructions", () => {
  const sections = {
    pi: "base",
    project_instructions: "project",
    codemode: "code",
    skills: "skills",
    context_mode: "context",
  };

  orderSharedPromptSections(sections);

  assert.deepEqual(Object.keys(sections), ["pi", "skills", "context_mode", "codemode", "project_instructions"]);
  assert.deepEqual(sections, {
    pi: "base",
    skills: "skills",
    context_mode: "context",
    codemode: "code",
    project_instructions: "project",
  });
});

test("leaves sections unchanged when project instructions are absent", () => {
  const sections = { pi: "base", codemode: "code", context_mode: "context" };
  const before = Object.entries(sections);
  orderSharedPromptSections(sections);
  assert.deepEqual(Object.entries(sections), before);
});

test("orders the sections from the final before_agent_start hook", () => {
  const getHandler = loadHandler(createPromptSectionOrderExtension());
  const sections = { project_instructions: "project", codemode: "code", context_mode: "context" };
  getHandler()({ systemPromptOptions: { sections } }, {});
  assert.deepEqual(Object.keys(sections), ["context_mode", "codemode", "project_instructions"]);
});
