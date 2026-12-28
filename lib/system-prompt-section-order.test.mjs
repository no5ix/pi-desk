import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPromptSectionOrderExtension, orderSharedPromptSections } = await jiti.import("./system-prompt-section-order.ts");
const { getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");

function loadHandler(extension) {
  let handler;
  extension({
    on: (event, callback) => {
      assert.equal(event, "context_with_system");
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

  assert.equal(orderSharedPromptSections(sections), true);
  assert.deepEqual(Object.keys(sections), ["pi", "context_mode", "codemode", "project_instructions", "skills"]);
  assert.deepEqual(sections, {
    pi: "base",
    context_mode: "context",
    codemode: "code",
    project_instructions: "project",
    skills: "skills",
  });
  assert.equal(orderSharedPromptSections(sections), false);
});

test("leaves sections unchanged when project instructions are absent", () => {
  const sections = { pi: "base", codemode: "code", context_mode: "context" };
  const before = Object.entries(sections);
  assert.equal(orderSharedPromptSections(sections), false);
  assert.deepEqual(Object.entries(sections), before);
});

test("reorders the fully assembled provider transcript after system-message patches", () => {
  const getHandler = loadHandler(createPromptSectionOrderExtension());
  const messages = [
    {
      role: "system",
      content: "base prompt",
      sections: {
        project_instructions: "project instructions",
        skills: "shared skills",
      },
      toolsAdded: [{ name: "read", description: "Read files", parameters: { type: "object", properties: {} } }],
      timestamp: 0,
    },
    {
      role: "system",
      content: "",
      sections: { codemode: "code mode", context_mode: "context mode" },
      timestamp: 1,
    },
    { role: "user", content: "hello", timestamp: 2 },
  ];

  const result = getHandler()({ messages }, {});
  assert.ok(result);
  assert.deepEqual(result.messages.map((message) => message.role), ["system", "user"]);
  assert.deepEqual(Object.keys(result.messages[0].sections), [
    "context_mode",
    "codemode",
    "project_instructions",
    "skills",
  ]);
  assert.equal(result.messages[0].toolsAdded[0].name, "read");

  const prompt = getCurrentSystemPrompt(result.messages);
  assert.ok(prompt.indexOf("<context_mode>") < prompt.indexOf("<project_instructions>"));
  assert.ok(prompt.indexOf("<codemode>") < prompt.indexOf("<project_instructions>"));
});

test("does not collapse system messages when the sections are already ordered", () => {
  const getHandler = loadHandler(createPromptSectionOrderExtension());
  const messages = [
    {
      role: "system",
      content: "base prompt",
      sections: { context_mode: "context", codemode: "code", project_instructions: "project" },
      timestamp: 0,
    },
    { role: "system", content: "later patch", timestamp: 1 },
    { role: "user", content: "hello", timestamp: 2 },
  ];
  assert.equal(getHandler()({ messages }, {}), undefined);
});
