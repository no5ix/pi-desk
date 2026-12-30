import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  PARENT_TOOL_TEXT_LIMIT,
  buildSubagentPromptPlan,
  parentContextMessages,
  serializeParentContext,
  subagentPromptLoaderOptions,
} = await createJiti(import.meta.url).import("./subagent-prompt.ts");

const CODE_NAVIGATION_SYSTEM_PROMPT = (await createJiti(import.meta.url).import("./code-navigation-guidance.ts")).CODE_NAVIGATION_SYSTEM_PROMPT;
const SANDBOX_FIRST_EXECUTION_GUIDANCE = (await createJiti(import.meta.url).import("./sandbox/execution-guidance.ts")).SANDBOX_FIRST_EXECUTION_GUIDANCE;

test("a tool-free subagent uses only its profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Review carefully.",
    tools: [],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, true);
  assert.equal(plan.exactSystemPrompt, `Review carefully.\n\n${CODE_NAVIGATION_SYSTEM_PROMPT}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`);
  assert.deepEqual(plan.appendSystemPrompt, ["Review carefully.", CODE_NAVIGATION_SYSTEM_PROMPT, SANDBOX_FIRST_EXECUTION_GUIDANCE]);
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
  assert.deepEqual(plan.appendSystemPrompt, ["Explore carefully.", CODE_NAVIGATION_SYSTEM_PROMPT, SANDBOX_FIRST_EXECUTION_GUIDANCE, "Parent context"]);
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
    assert.deepEqual(plan.appendSystemPrompt, ["Use loaded resources.", CODE_NAVIGATION_SYSTEM_PROMPT, SANDBOX_FIRST_EXECUTION_GUIDANCE, "Parent context"]);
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
  assert.equal(plan.exactSystemPrompt, `Only these instructions.\n\n${CODE_NAVIGATION_SYSTEM_PROMPT}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`);
  assert.equal(plan.delegatedTask, "Inspect the parser.");
});

test("replace prompt mode sends inherited context with the task, since the exact prompt drops appendSystemPrompt (#2005)", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Only these instructions.",
    tools: ["read"],
    promptMode: "replace",
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });
  assert.equal(plan.chatOnly, false);
  assert.equal(plan.exactSystemPrompt, `Only these instructions.\n\n${CODE_NAVIGATION_SYSTEM_PROMPT}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`);
  // The exact prompt carries global guidance, while inherited conversation context remains in the task.
  assert.deepEqual(plan.appendSystemPrompt, ["Only these instructions.", CODE_NAVIGATION_SYSTEM_PROMPT, SANDBOX_FIRST_EXECUTION_GUIDANCE]);
  assert.equal(plan.delegatedTask, "Inspect the parser.\n\nParent context");
});

test("an exact-prompt child never gets the parent's copy twice (#2005)", () => {
  for (const promptMode of ["replace", "append"]) {
    for (const tools of [[], ["read"]]) {
      const plan = buildSubagentPromptPlan({
        profileSystemPrompt: "Profile body.",
        tools,
        promptMode,
        task: "Inspect the parser.",
        inheritedParentContext: "Parent context",
      });
      const inTask = plan.delegatedTask.includes("Parent context");
      const inAppend = plan.appendSystemPrompt.some((entry) => entry.includes("Parent context"));
      assert.equal(inTask && inAppend, false, `${promptMode}/${tools.length} tools`);
      assert.equal(inTask, plan.exactSystemPrompt !== undefined, `${promptMode}/${tools.length} tools`);
    }
  }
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

const assistant = (content) => ({
  role: "assistant",
  content,
  api: "faux",
  provider: "faux",
  model: "faux-model",
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "toolUse",
  timestamp: 1,
});

test("parent context keeps only what the model sees: text, tool calls and tool result text (#2005)", () => {
  const messages = [
    { role: "system", content: "", sections: { project_context: "PARENT_AGENTS_MD" }, toolsAdded: [{ name: "read", parameters: {} }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "image", data: "BASE64DATA", mimeType: "image/png" }], timestamp: 1 },
    assistant([
      { type: "thinking", thinking: "private reasoning", thinkingSignature: "SIG" },
      { type: "text", text: "Reading.", textSignature: "TSIG" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" }, thoughtSignature: "THSIG" },
    ]),
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file body" }], details: { diff: "DETAILS" }, isError: false, timestamp: 1 },
    assistant([{ type: "thinking", thinking: "only thinking" }]),
    { role: "custom", customType: "note", content: "From an extension", display: true, details: { hidden: "CUSTOM_DETAILS" }, timestamp: 1 },
    { role: "bashExecution", command: "ls", output: "a.ts", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 },
    { role: "bashExecution", command: "secret", output: "EXCLUDED", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 1 },
  ];
  assert.deepEqual(parentContextMessages(messages), [
    { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "text", text: "[image/png image omitted]" }] },
    { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }] },
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file body" }] },
    { role: "user", content: [{ type: "text", text: "From an extension" }] },
    { role: "user", content: [{ type: "text", text: "Ran `ls`\n```\na.ts\n```" }] },
  ]);
});

test("a huge tool result's details or image does not crowd out the latest user message (#2005)", () => {
  const messages = [
    { role: "system", content: "s".repeat(80_000), timestamp: 1 },
    { role: "user", content: "first", timestamp: 1 },
    assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "shot.png" } }]),
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "image", data: "A".repeat(80_000), mimeType: "image/png" }],
      details: { output: "d".repeat(80_000) },
      isError: false,
      timestamp: 1,
    },
    { role: "user", content: [{ type: "text", text: "LATEST_USER_MARKER" }], timestamp: 1 },
  ];
  const text = serializeParentContext(messages, 1_000);
  assert.ok(!text.startsWith("[Parent context truncated"));
  assert.ok(text.includes("first"));
  assert.ok(text.includes("LATEST_USER_MARKER"));
  assert.ok(text.length < 1_000);
});

test("a long tool text keeps its start and end, so a read file does not push out the request before it (#2005)", () => {
  const source = `START\n${"\tconst value = \"x\";\n".repeat(2_400)}END`;
  const messages = [
    { role: "user", content: "REQUEST_MARKER: read big.ts and have a reviewer check it", timestamp: 1 },
    assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "big.ts" } }]),
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: source }], isError: false, timestamp: 1 },
    assistant([{ type: "toolCall", id: "call-2", name: "write", arguments: { path: "copy.ts", content: source } }]),
  ];
  assert.ok(JSON.stringify(source).length > 50_000);
  const text = serializeParentContext(messages, 50_000);
  assert.ok(!text.startsWith("[Parent context truncated"));
  assert.ok(text.includes("REQUEST_MARKER"));
  const [, , result, call] = JSON.parse(text);
  for (const clipped of [result.content[0].text, call.content[0].arguments.content]) {
    assert.ok(clipped.startsWith("START"));
    assert.ok(clipped.endsWith("END"));
    assert.match(clipped, /\[… \d+ characters omitted …\]/);
    assert.ok(clipped.length < PARENT_TOOL_TEXT_LIMIT + 50);
  }
  assert.equal(call.content[0].arguments.path, "copy.ts");

  const emoji = "😀".repeat(PARENT_TOOL_TEXT_LIMIT);
  const [, , clippedResult] = parentContextMessages([
    messages[0], messages[1],
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: emoji }], isError: false, timestamp: 1 },
  ]);
  assert.doesNotMatch(clippedResult.content[0].text, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
});

test("parent context over the limit keeps the newest whole messages and says how many were cut (#2005)", () => {
  const messages = [
    { role: "user", content: "first", timestamp: 1 },
    assistant([{ type: "text", text: "a".repeat(100) }]),
    { role: "user", content: "middle", timestamp: 1 },
    { role: "user", content: "latest", timestamp: 1 },
  ];
  const visible = parentContextMessages(messages);
  assert.equal(serializeParentContext(messages, 10_000), JSON.stringify(visible));

  const limit = JSON.stringify(visible.slice(2)).length;
  assert.equal(serializeParentContext(messages, limit), `[Parent context truncated: 2 older messages omitted]\n${JSON.stringify(visible.slice(2))}`);
  assert.equal(serializeParentContext(messages, limit - 1), `[Parent context truncated: 3 older messages omitted]\n${JSON.stringify(visible.slice(3))}`);

  const huge = [{ role: "user", content: "old", timestamp: 1 }, { role: "user", content: `${"x".repeat(200)}END`, timestamp: 1 }];
  const tail = serializeParentContext(huge, 50);
  assert.ok(tail.startsWith("[Parent context truncated: 1 older message omitted, and the start of the latest one]\n…"));
  assert.ok(tail.endsWith(`END"}`));
  assert.equal(tail.split("\n")[1].length, 51);

  // A cut that falls inside an emoji drops its lone second half instead of keeping it.
  const emoji = [{ role: "user", content: "old", timestamp: 1 }, { role: "user", content: `${"😀".repeat(40)}END`, timestamp: 1 }];
  for (const cutAt of [49, 50]) {
    const kept = serializeParentContext(emoji, cutAt).split("\n")[1].slice(1);
    assert.ok(kept.isWellFormed(), `limit ${cutAt}`);
    assert.ok(kept.endsWith(`END"}`));
  }
});

test("a truncated window never opens on a tool result whose call was cut (#2005)", () => {
  const messages = [
    { role: "user", content: `OLD_REQUEST_${"r".repeat(200)}`, timestamp: 1 },
    assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }]),
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "a".repeat(120) }], isError: false, timestamp: 1 },
    { role: "user", content: "LATEST_USER_MARKER", timestamp: 1 },
  ];
  const visible = parentContextMessages(messages);
  const whole = JSON.stringify(visible);
  // A budget that admits the last two messages exactly, so the window would open on the result.
  const text = serializeParentContext(messages, JSON.stringify(visible.slice(2)).length);
  const window = JSON.parse(text.slice(text.indexOf("\n") + 1));
  assert.equal(window.length, 1, "the orphan result is dropped, not kept beside the newest turn");
  assert.equal(window[0].role, "user");
  assert.ok(text.includes("LATEST_USER_MARKER"));
  assert.ok(text.includes("3 older messages omitted"), text.split("\n")[0]);
  assert.ok(whole.length > JSON.stringify(visible.slice(2)).length, "the conversation is over the budget, so this is a real cut");

  // A window that opens on a call keeps the pair beside it.
  const pairLimit = JSON.stringify(visible.slice(1)).length;
  const kept = serializeParentContext(messages, pairLimit);
  const pair = JSON.parse(kept.slice(kept.indexOf("\n") + 1));
  assert.deepEqual(pair.map((message) => message.role), ["assistant", "toolResult", "user"]);
});

test("a compaction summary is inherited as the parent's own summary text, newest first (#2005)", () => {
  const messages = [
    { role: "user", content: `OLD_TURN_${"o".repeat(300)}`, timestamp: 1 },
    { role: "compactionSummary", summary: "SUMMARY_MARKER: the parser was moved, tests pass", tokensBefore: 1200, timestamp: 1 },
    { role: "user", content: "LATEST_USER_MARKER", timestamp: 1 },
  ];
  const visible = parentContextMessages(messages);
  assert.equal(visible.length, 3);
  assert.match(visible[1].content[0].text, /compacted into the following summary/);
  assert.ok(serializeParentContext(messages, 10_000).includes("SUMMARY_MARKER"));

  // Over the budget the summary survives with the newest turn; the raw turn before it goes.
  const limit = JSON.stringify(visible.slice(1)).length;
  const text = serializeParentContext(messages, limit);
  assert.ok(text.includes("SUMMARY_MARKER"), "the recent summary is the useful context");
  assert.ok(text.includes("LATEST_USER_MARKER"));
  assert.ok(!text.includes("OLD_TURN_"));
});

test("an empty, malformed, or unreadable parent context never ends a child's creation (#2005)", () => {
  assert.equal(serializeParentContext([], 1_000), "[]");
  // A shape pi's converter has no case for is dropped, and the copy stays valid JSON.
  assert.equal(serializeParentContext([{ role: "nonsense", content: "x" }], 1_000), "[]");
  // An entry that cannot be read at all degrades to the raw messages rather than throwing.
  const text = serializeParentContext([null, { role: "user", content: "LATEST_USER_MARKER" }], 1_000);
  assert.ok(text.includes("LATEST_USER_MARKER"));
  assert.ok(text.includes("null"));
  // A one-message conversation larger than the whole budget keeps the end of that message.
  const tail = serializeParentContext([{ role: "user", content: `${"x".repeat(200)}END`, timestamp: 1 }], 40);
  assert.ok(tail.endsWith(`END"}`));
  assert.equal(tail.split("\n")[1].length, 41);
});
