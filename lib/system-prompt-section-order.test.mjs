import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createPromptSectionOrderExtension,
  orderSharedPromptSections,
  orderedEffectiveSystemPrompt,
} = await jiti.import("./system-prompt-section-order.ts");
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

// The SDK renders every section as "<name>\nbody\n</name>", and the project instructions
// live as a <project_instructions path="..."> block inside the project_context section.
const section = (name, body) => `<${name}>\n${body}\n</${name}>`;
const PROJECT_CONTEXT = '<project_instructions path="/project/AGENTS.md">\nPROJECT-RULE\n</project_instructions>';

/** The assembled transcript as the SDK persists it: built-in sections first, extension
 * sections appended by later system-message patches. */
function assembledTranscript() {
  return [
    {
      role: "system",
      content: "base prompt",
      sections: {
        preamble: "You are a coding assistant running inside pi.",
        tools: section("tools", "- read: Read files\n\nAdditional tools may be available."),
        rules: section("rules", "- Use codemode to batch calls"),
        project_context: PROJECT_CONTEXT,
        skills: section("skills", "shared skills"),
        cwd: section("cwd", "/project"),
      },
      toolsAdded: [{ name: "read", description: "Read files", parameters: { type: "object", properties: {} } }],
      timestamp: 0,
    },
    {
      role: "system",
      content: "",
      sections: { codemode: section("codemode", "code mode"), context_mode: section("context_mode", "context mode") },
      timestamp: 1,
    },
    { role: "user", content: "hello", timestamp: 2 },
  ];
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

test("anchors on the SDK's project_context section that carries the project instructions", () => {
  const sections = {
    preamble: "base",
    tools: section("tools", "- read: Read files"),
    project_context: PROJECT_CONTEXT,
    skills: section("skills", "skills"),
    cwd: section("cwd", "/project"),
    context_mode: section("context_mode", "context"),
    codemode: section("codemode", "code"),
  };

  assert.equal(orderSharedPromptSections(sections), true);
  assert.deepEqual(Object.keys(sections), [
    "preamble",
    "tools",
    "context_mode",
    "codemode",
    "project_context",
    "skills",
    "cwd",
  ]);
});

test("anchors on a section whose text carries the project_instructions tag", () => {
  const sections = {
    preamble: "base",
    context_files: PROJECT_CONTEXT,
    context_mode: "context",
  };

  assert.equal(orderSharedPromptSections(sections), true);
  assert.deepEqual(Object.keys(sections), ["preamble", "context_mode", "context_files"]);
});

test("leaves sections unchanged when project instructions are absent", () => {
  const sections = { pi: "base", codemode: "code", context_mode: "context" };
  const before = Object.entries(sections);
  assert.equal(orderSharedPromptSections(sections), false);
  assert.deepEqual(Object.entries(sections), before);
});

test("reorders the fully assembled provider transcript after system-message patches", () => {
  const getHandler = loadHandler(createPromptSectionOrderExtension());
  const messages = assembledTranscript();

  const result = getHandler()({ messages }, {});
  assert.ok(result);
  assert.deepEqual(result.messages.map((message) => message.role), ["system", "user"]);
  assert.deepEqual(Object.keys(result.messages[0].sections), [
    "preamble",
    "tools",
    "rules",
    "context_mode",
    "codemode",
    "project_context",
    "skills",
    "cwd",
  ]);
  assert.equal(result.messages[0].toolsAdded[0].name, "read");

  const prompt = getCurrentSystemPrompt(result.messages);
  const contextMode = prompt.indexOf("<context_mode>");
  const codeMode = prompt.indexOf("<codemode>");
  const projectInstructions = prompt.indexOf("<project_instructions");
  assert.ok(contextMode >= 0, "the rendered provider prompt carries the Context Mode section");
  assert.ok(codeMode >= 0, "the rendered provider prompt carries the Code mode section");
  assert.ok(projectInstructions >= 0, "the rendered provider prompt carries the project instructions");
  assert.ok(contextMode < codeMode, "Context Mode renders before Code mode");
  assert.ok(codeMode < projectInstructions, "both shared sections render before the project instructions");
  assert.ok(
    prompt.includes("</codemode>\n\n<project_instructions"),
    "the moved sections end directly at the project instructions",
  );
});

test("orderedEffectiveSystemPrompt renders the transcript in provider-facing order", () => {
  const prompt = orderedEffectiveSystemPrompt(assembledTranscript());
  assert.ok(prompt);
  const contextMode = prompt.indexOf("<context_mode>");
  const codeMode = prompt.indexOf("<codemode>");
  const projectInstructions = prompt.indexOf("<project_instructions");
  assert.ok(contextMode >= 0 && codeMode >= 0 && projectInstructions >= 0);
  assert.ok(contextMode < codeMode && codeMode < projectInstructions);
  assert.ok(prompt.includes("</codemode>\n\n<project_instructions"));
  assert.ok(prompt.includes("PROJECT-RULE"), "the project instructions keep their content");
});

test("orderedEffectiveSystemPrompt matches the plain replay when there is nothing to move", () => {
  const messages = [
    { role: "system", content: "plain prompt", timestamp: 0 },
    { role: "user", content: "hello", timestamp: 1 },
  ];
  assert.equal(orderedEffectiveSystemPrompt(messages), getCurrentSystemPrompt(messages));
  assert.equal(orderedEffectiveSystemPrompt([]), null);
  assert.equal(orderedEffectiveSystemPrompt(undefined), null);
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
