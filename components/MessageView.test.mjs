import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  MessageView,
  ThinkingBlock,
  getTokenEstimateText,
  getToolCallInputText,
  replaceUserMessageText,
} = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { splitFinalAssistantBlocks } = await jiti.import("@/lib/message-display");
const { clearExpandedToolCalls, setToolCallExpanded } = await jiti.import("@/lib/tool-call-expansion");

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, { message, ...props }),
    ),
  );
}

test("image user messages hide SDK resize hints without mutating history", () => {
  const note = "[Image: original 2100x1180, displayed at 2000x1124. Multiply coordinates by 1.05 to map to original image.]";
  const message = { role: "user", content: [
    { type: "text", text: `你好\n\n${note}` },
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
  ], timestamp: 1 };
  const before = JSON.stringify(message);
  const html = renderMessage(message);
  assert.match(html, /你好/);
  assert.match(html, /<img/);
  assert.doesNotMatch(html, /Multiply coordinates/);
  assert.equal(JSON.stringify(message), before);
  assert.match(renderMessage({ ...message, content: [{ type: "text", text: note }] }), /Multiply coordinates/);
});

test("a running session never disables a prompt's \"Edit from here\"", () => {
  // The ask is the moment: the prompt is sent, the run is going, and rewriting that prompt is the
  // one thing the reader wants. The click opens the row's own composer and leaves the run alone, so
  // the control is a control — and its tip says when the rewrite can land (pi's `navigate_tree`
  // needs an idle session, so a send made mid-run is refused back into the row's box).
  const message = { role: "user", content: [{ type: "text", text: "don't test, just commit and push" }], timestamp: 1 };
  const props = { entryId: "e1", onEditContent() {} };
  const running = renderMessage(message, { ...props, editDuringRun: true });
  assert.match(running, /Edit from here/, "the row carries the action");
  assert.match(running,
    /title="Edit from here — the run keeps going; the rewrite branches from this prompt when the run ends"/,
    "and names when the rewrite can land");
  assert.doesNotMatch(running, /<button[^>]*\bdisabled\b/, "no row action is disabled by a running session");
  assert.match(renderMessage(message, { ...props, editDuringRun: false }),
    /title="Edit from here — branches within this session"/,
    "the idle session's tip stays the plain branch sentence on the same button");
});

test("updates a reused message when its written files change", () => {
  const props = { message: { role: "assistant", content: [] } };
  assert.equal(MessageView.compare(props, props), true);
  assert.equal(MessageView.compare(props, { ...props, writtenFiles: [{ path: "/tmp/result.txt" }] }), false);
});

test("previews the first thinking line and reveals the full text with the saved default", () => {
  const previousWindow = globalThis.window;
  try {
    for (const expanded of [false, true]) {
      globalThis.window = { localStorage: { getItem: () => String(expanded) } };
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        null,
        React.createElement(ThinkingBlock, {
          block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
          blockIndex: 2,
          duration: 3,
          // The saved default reaches the reply the user is reading; an older reply's
          // thinking stays folded, which is what keeps a long conversation readable.
          latestReply: true,
        }),
      ));
      assert.match(html, new RegExp(`aria-expanded="${expanded}"`));
      assert.equal((html.match(/>[^<]*Independent reasoning[^<]*</g) ?? []).length, 1);
      assert.equal(html.includes("Detailed second line."), expanded);
      assert.match(html, /aria-label="Thinking: /);
      assert.match(html, /3s/);
    }
    // The switch on, and this is not the newest reply: folded, and the text unrendered.
    globalThis.window = { localStorage: { getItem: () => "true" } };
    const history = renderToStaticMarkup(React.createElement(
      I18nProvider,
      null,
      React.createElement(ThinkingBlock, {
        block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
        blockIndex: 2,
        duration: 3,
      }),
    ));
    assert.match(history, /aria-expanded="false"/, "the switch no longer unfolds every thinking card in the file");
    assert.ok(!history.includes("Detailed second line."), "and a folded card renders no text");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("shows deferred thinking previews without loading the full content", () => {
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Historical first line", deferred: true }],
  });
  assert.match(html, />Historical first line<\/span>/);
  assert.match(html, /aria-expanded="false"/);
});

test("marks only the matched text block after splitting thinking and the final answer", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "Thinking about the result" },
      { type: "text", text: "Process text" },
      { type: "toolCall", toolCallId: "read-1", toolName: "read", input: {} },
      { type: "text", text: "First answer" },
      { type: "text", text: "Matched pi-cwd-spark answer" },
    ],
  };
  const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message);
  for (const index of [2, 4, 5]) {
    const searchBlock = message.content[index];
    for (const content of [processBlocks, answerBlocks]) {
      const html = renderMessage({ ...message, content }, { searchBlock });
      assert.equal((html.match(/data-search-target="true"/g) ?? []).length, content.includes(searchBlock) ? 1 : 0);
      if (content.includes(searchBlock)) {
        assert.match(html, new RegExp(`data-search-target="true">(?:(?!data-message-text)[\\s\\S])*${searchBlock.text}`));
      }
    }
  }
});

test("keeps streamed tool input out of collapsed markup while counting it", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-1",
    toolName: "write",
    input: {},
    rawInput: '{"path":"/tmp/file","content":"secret-stream-fragment',
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { isStreaming: true });

  assert.match(html, /write/);
  assert.match(html, /Generating parameters/);
  assert.doesNotMatch(html, /secret-stream-fragment/);
  assert.equal(getToolCallInputText(block), block.rawInput);
  assert.equal(getTokenEstimateText(block), block.rawInput);
});

test("renders completed write tool content as readable file text, including aliases", () => {
  const content = 'first line\n"quoted" café 中文\nlast line\n';
  for (const toolName of ["write", "Write", "write_file", "fs.write", "mcp_write"]) {
    const block = {
      type: "toolCall", toolCallId: `call-${toolName}`, toolName,
      input: { file_path: "src/example.ts", content },
    };
    clearExpandedToolCalls();
    setToolCallExpanded(block.toolCallId, true);
    try {
      const html = renderMessage({ role: "assistant", content: [block] });
      assert.ok(html.includes("src/example.ts"));
      assert.ok(textOf(html).includes(content), toolName);
      assert.doesNotMatch(textOf(html), /"content":/);
      assert.equal(getToolCallInputText(block), JSON.stringify(block.input, null, 2));
    } finally {
      clearExpandedToolCalls();
    }
  }
});

test("keeps generic input for extra write arguments, empty or non-text content, streaming, and other tools", () => {
  const cases = [
    { input: { path: "notes.md", content: "text", mode: "append" } },
    { input: { path: "empty.txt", content: "" } },
    { input: { path: "empty.txt", content: null } },
    { input: { path: "long/".repeat(30) + "file.txt", content: "text" } },
    { input: { path: "one.txt", file_path: "two.txt", content: "text" } },
    { input: { path: 42, content: "text" } },
    { input: { content: "text" } },
    { input: { path: "empty.txt" } },
    { input: { path: "a.ts", content: "partial" }, rawInput: '{"path":"a.ts","content":"one\\ntwo' },
    { toolName: "other_tool", input: { path: "notes.md", content: "text" } },
  ];
  for (const [index, fields] of cases.entries()) {
    const block = { type: "toolCall", toolCallId: `call-write-fallback-${index}`, toolName: "write", ...fields };
    clearExpandedToolCalls();
    setToolCallExpanded(block.toolCallId, true);
    try {
      const html = renderMessage({ role: "assistant", content: [block] });
      assert.ok(textOf(html).includes(getToolCallInputText(block)), String(index));
    } finally {
      clearExpandedToolCalls();
    }
  }
});

test("shows a tool result's coloured output as plain text, not escape-code boxes", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-bash-eslint",
    toolName: "bash",
    input: { command: "node_modules/.bin/eslint hooks/useSessionUiState.ts" },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    toolName: "bash",
    content: [{
      type: "text",
      text: "\x1b[0m\x1b[33m\x1b[1m✖ 2 problems (0 errors, 2 warnings)\x1b[22m\x1b[39m\x1b[0m",
    }],
  };
  clearExpandedToolCalls();
  setToolCallExpanded(block.toolCallId, true);
  try {
    const html = renderMessage({ role: "assistant", content: [block] }, {
      toolResults: new Map([[block.toolCallId, result]]),
    });
    const text = textOf(html);
    assert.ok(text.includes("✖ 2 problems (0 errors, 2 warnings)"));
    assert.ok(!text.includes("\x1b["), "the plain-text pane shows no escape-code boxes");
  } finally {
    clearExpandedToolCalls();
  }
});

test("renders subagents as standard tool calls with only an extra session button", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-agent-1",
    toolName: "Agent",
    input: {
      subagent_type: "Explore",
      prompt: "Find the parser",
      description: "Find parser",
    },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Parser is in lib/parser.ts" }],
    details: {
      kind: "pi-web-subagent",
      sessionId: "child-session",
      profile: "Explore",
      description: "Find parser",
      status: "completed",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, result]]),
    onOpenSession() {},
  });

  // A tool call is a band of its own, in its success state: the class carries the
  // state and app/native-theme.css paints the depth (a 4% inline wash read as blank).
  assert.match(html, /class="tool-call-card"/);
  assert.match(html, />Agent</);
  assert.match(html, />Explore</);
  assert.match(html, /aria-label="Open sub-agent session"/);
  assert.doesNotMatch(html, />completed</);
  assert.doesNotMatch(html, />Find parser</);

  const ordinaryHtml = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ ...block, toolCallId: "call-extension-1", toolName: "extension_tool" }],
  }, {
    toolResults: new Map(),
    onOpenSession() {},
  });
  assert.doesNotMatch(ordinaryHtml, /Open sub-agent session/);
});

const COMPLETE_SKILL_EXPANSION = `<skill name="review" location="/skills/review/SKILL.md">
References are relative to /skills/review.

Review the supplied files.
</skill>

src/main.ts`;

test("renders a provider error when the assistant message has no content", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "OpenAI API error (403): <html>request forbidden</html>",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /Error: OpenAI API error \(403\)/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
});

test("renders a truncation notice for stopReason length", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "thinking", thinking: "Long reasoning chain" }],
    stopReason: "length",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /output limit was reached before an answer/i);
  assert.doesNotMatch(html, /follow-up/i);
});

test("keeps the follow-up hint when a truncated response already has text", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "text", text: "Partial answer" }],
    stopReason: "length",
  });

  assert.match(html, /Partial answer/);
  assert.match(html, /follow-up/i);
  assert.doesNotMatch(html, /Compact context/);
});

test("offers compaction on an unanswered truncation and keeps its error with the reply", () => {
  let compacted = 0;
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  }, {
    onCompact: () => { compacted += 1; },
    compactError: "Summarization failed: generation hit the token cap",
  });

  assert.match(html, /Compact context/);
  assert.match(html, /generation hit the token cap/);
  assert.equal(compacted, 0);
});

test("renders partial assistant content before the provider error", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "error",
    errorMessage: "Connection closed",
  });

  assert.match(html, /Partial response/);
  assert.match(html, /Error: Connection closed/);
});

test("marks persisted assistant messages with their source entry", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Select this response" }],
  }, { entryId: "assistant-entry" });

  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /data-entry-id="assistant-entry"/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION,
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMessage({
    role: "user",
    content: '<skill name="review" location="/skills/review/SKILL.md">\nordinary user text',
  });

  assert.match(html, /ordinary user text/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("shows every line of pasted plain text in a user message (#680)", () => {
  const lines = [
    "第1题（看门狗）",
    "嵌入式系统中，看门狗（WatchDog）的基本工作原理是（ ）",
    "A. 监控系统温度，过热时自动降频",
    "B. 计数器自动计数，程序定期将其重置；若程序跑飞计数器溢出，则系统复位重启",
  ];
  const expected = `<p>${lines.join("<br/>")}</p>`;

  for (const lineEnding of ["\n", "\r\n", "\r"]) {
    const html = renderMessage({ role: "user", content: lines.join(lineEnding) });
    assert.ok(html.includes(expected), JSON.stringify(lineEnding));
    assert.doesNotMatch(html, /\r/);
  }

  const listHtml = renderMessage({
    role: "user",
    content: [{ type: "text", text: "1. 看门狗的原理是（ ）\nA. 监控温度\nB. 计数器" }],
  });
  assert.match(listHtml, /<li>看门狗的原理是（ ）<br\/>A\. 监控温度<br\/>B\. 计数器<\/li>/);
});

test("keeps assistant soft line breaks as Markdown paragraphs", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "one\ntwo" }] });

  assert.match(html, /<p>one\ntwo<\/p>/);
  assert.doesNotMatch(html, /<br/);
});

test("renders lone carriage returns in compact command arguments as line breaks", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION.replace("src/main.ts", "src/main.ts\rsrc/app.ts"),
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts\nsrc\/app\.ts/);
  assert.doesNotMatch(html, /\r/);
});

test("keeps attached images when restoring a compact command for editing", () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const restored = replaceUserMessageText({
    role: "user",
    content: [{ type: "text", text: COMPLETE_SKILL_EXPANSION }, image],
  }, "/skill:review src/main.ts");

  assert.deepEqual(restored.content, [
    { type: "text", text: "/skill:review src/main.ts" },
    image,
  ]);
});

test("renders user-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "user",
    content: [
      { type: "text", text: "inspect this" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("marks apply_patch returned failures as errors even when isError is unset", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-patch-1",
    toolName: "apply_patch",
    input: {
      input: "*** Begin Patch\n*** Update File: src/a.ts\n-old\n+new\n*** End Patch",
    },
  };
  const failed = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "apply_patch failed.\nRecovery: MUST read src/a.ts before retrying." }],
    details: {
      result: { appliedFiles: [], failures: [{ filePath: "src/a.ts", message: "context mismatch" }] },
    },
  };
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [block],
  }, { toolResults: new Map([[block.toolCallId, failed]]) });

  assert.match(html, /class="tool-call-card is-error"/);
  assert.match(html, />apply_patch</);
  assert.doesNotMatch(html, /class="tool-call-card"/);
});

test("renders custom-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "custom",
    customType: "extension",
    content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("shows tool-result images while the tool details stay collapsed", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-shot-1",
    toolName: "page_screenshot",
    input: { tabId: 7 },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [
      { type: "text", text: "captured-1280x720" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map([[block.toolCallId, result]]) });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
  assert.doesNotMatch(html, /captured-1280x720/);
  assert.doesNotMatch(html, /"tabId"/);
});

test("uses the unanswered truncation notice for an empty length reply", () => {
  // A nearly full context can clamp the output so far that nothing, not even
  // thinking, comes back; the notice must not blame thinking alone.
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  });

  assert.match(html, /output limit was reached before an answer/i);
  assert.match(html, /nearly full context/i);
  assert.doesNotMatch(html, /follow-up/i);
});


function textOf(html) {
  return html.replace(/<[^>]+>/g, "").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
}

function codemodeCall(toolCallId, code) {
  return { type: "toolCall", toolCallId, toolName: "codemode", input: { code } };
}

function renderCodemode(block, result) {
  return renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map(result ? [[block.toolCallId, result]] : []) });
}

const CODEMODE_SCRIPT = "// @options: {\"timeoutMs\": 5000}\nconst files = await tools.ls({ path: \".\" });\nreturn files.length;";

test("collapses a codemode call to its first script line and call count", (t) => {
  const block = codemodeCall("call-codemode-collapsed", CODEMODE_SCRIPT);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }, { type: "text", text: "3" }],
    details: {
      calls: [
        { id: "call-codemode-collapsed/1", name: "ls", args: "{\"path\":\".\"}", status: "ok", durationMs: 4 },
        { id: "call-codemode-collapsed/2", name: "read", args: "{\"path\":\"a\"}", status: "ok", durationMs: 2 },
      ],
    },
  });
  const text = textOf(html);
  assert.match(text, /codemode/);
  assert.match(text, /const files = await tools\.ls\(\{ path: "\." \}\);/);
  assert.match(text, /2 calls/);
  assert.doesNotMatch(text, /@options/);
  assert.doesNotMatch(text, /"code"/);
  assert.doesNotMatch(text, /Tool calls/);
});

test("expands a codemode call into its script, its calls, and the output without the header", (t) => {
  const block = codemodeCall("call-codemode-expanded", CODEMODE_SCRIPT);
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const calls = Array.from({ length: 23 }, (_, index) => ({
    id: `call-codemode-expanded/${index + 1}`,
    name: index === 22 ? "bash" : "read",
    args: `{"path":"file-${index + 1}"}`,
    status: index === 22 ? "error" : "ok",
    durationMs: 1500,
    ...(index === 22 ? { error: "exit code 2" } : {}),
  }));
  calls.push(
    { id: "call-codemode-expanded/24", name: "models.classify", args: "", status: "ok", cost: 0.004 },
    { id: "call-codemode-expanded/25", name: "models.classify", args: "", status: "ok", cost: 0.006 },
  );
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    isError: true,
    content: [
      { type: "text", text: "Script failed\nWall time 4.2 seconds\nOutput:\n" },
      { type: "text", text: "Script error:\nError: exit code 2" },
    ],
    details: { calls },
  });
  const text = textOf(html);

  // The script sits in the plain box any tool's input uses, not a highlighted code block.
  assert.doesNotMatch(html, /markdown-code-block/);
  assert.equal(textOf(html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)[1]), CODEMODE_SCRIPT);
  assert.match(text, /Tool calls/);
  assert.match(text, /Show 5 earlier calls/);
  // The newest 20 of 25 calls are listed; the 5 oldest are folded.
  assert.doesNotMatch(text, /"file-5"/);
  assert.match(text, /"file-6"/);
  assert.match(text, /bash\{"path":"file-23"\}1\.5s/);
  assert.match(text, /exit code 2/);
  assert.match(html, /aria-label="Failed"/);
  assert.match(text, /Model calls: \$0\.01/);
  assert.match(text, /Script error:\nError: exit code 2/);
  assert.doesNotMatch(text, /Wall time/);
  assert.doesNotMatch(text, /"code":/);
});

test("shows a running script's calls without an empty output", (t) => {
  const block = codemodeCall("call-codemode-running", "await tools.read({ path: \"a\" })");
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [],
    details: {
      calls: [{ id: "call-codemode-running/201", name: "read", args: "{\"path\":\"a\"}", status: "running" }],
      omittedCalls: 200,
    },
  });
  const text = textOf(html);
  assert.match(text, /201 calls/);
  assert.match(text, /200 earlier calls not shown/);
  assert.match(html, /aria-label="Running"/);
  assert.doesNotMatch(text, /No output/i);
});

test("keeps the generic view for a codemode call whose input is still streaming or has no script", (t) => {
  const streaming = { ...codemodeCall("call-codemode-streaming", ""), input: {}, rawInput: "{\"code\":\"const secret" };
  setToolCallExpanded(streaming.toolCallId, true);
  t.after(() => setToolCallExpanded(streaming.toolCallId, false));
  const streamingText = textOf(renderCodemode(streaming));
  assert.match(streamingText, /Generating parameters/);
  assert.match(streamingText, /\{"code":"const secret/);
  assert.doesNotMatch(streamingText, /Tool calls/);

  const other = { type: "toolCall", toolCallId: "call-codemode-other", toolName: "codemode", input: { script: "x" } };
  setToolCallExpanded(other.toolCallId, true);
  t.after(() => setToolCallExpanded(other.toolCallId, false));
  assert.match(textOf(renderCodemode(other)), /"script": "x"/);
});

test("labels an MCP call server/tool and indents a JSON result", (t) => {
  const block = {
    type: "toolCall",
    toolCallId: "call-mcp-1",
    toolName: "mcp__docs_v2__search",
    input: { query: "codemode" },
  };
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, {
      role: "toolResult",
      toolCallId: block.toolCallId,
      content: [{ type: "text", text: "{\"hits\":[{\"title\":\"Code mode\"}]}" }],
      details: { server: "docs.v2", tool: "search" },
    }]]),
  });
  const text = textOf(html);
  assert.match(text, /docs\.v2\/search/);
  assert.match(html, /title="mcp__docs_v2__search"/);
  assert.match(text, /\{\n {2}"hits": \[\n {4}\{\n {6}"title": "Code mode"/);
});

test("keeps the registered name where no result names the server and tool", (t) => {
  // Sanitizing maps docs.v2/search.pages and docs_v2/search_pages to one name, so it is not split.
  const block = { type: "toolCall", toolCallId: "call-mcp-running", toolName: "mcp__docs_v2__search_pages", input: {} };
  const running = textOf(renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map() }));
  assert.match(running, /mcp__docs_v2__search_pages/);
  assert.doesNotMatch(running, /docs_v2\//);

  // A codemode script's calls carry only that name, which is also what the script calls.
  const script = codemodeCall("call-codemode-mcp", "await tools.mcp__docs_v2__search_pages({})");
  setToolCallExpanded(script.toolCallId, true);
  t.after(() => setToolCallExpanded(script.toolCallId, false));
  const html = renderCodemode(script, {
    role: "toolResult",
    toolCallId: script.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    details: { calls: [{ id: "call-codemode-mcp/1", name: "mcp__docs_v2__search_pages", args: "{}", status: "ok" }] },
  });
  assert.match(textOf(html), /mcp__docs_v2__search_pages\{\}/);
});

test("a reply's model line keeps its time and names no model", () => {
  // The web chat used to print `ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF:IQ3_S(Splash)`
  // above every answer: a quantisation string the user reads as noise, and the one
  // place a self-hosted model's whole identifier lands in the transcript.
  const html = renderMessage({
    role: "assistant",
    provider: "ukisai",
    model: "Swift-1.5-Qwen3.8-Flash:IQ3_S(Splash)",
    timestamp: 1763000000000,
    content: [{ type: "text", text: "Done." }],
  });
  const at = html.indexOf("message-assistant-model");
  assert.ok(at > 0, "the line is there");
  const line = html.slice(at, html.indexOf("message-assistant-content"));
  assert.ok(line.length > 20, `the line before the reply's body (${line.length})`);
  assert.match(line, /message-assistant-model-time/, "the clock stays");
  assert.doesNotMatch(line, /ukisai|Swift|IQ3_S/, "the provider and the model do not");
});

test("the two timestamps of a finished reply carry the full date, not only the clock", () => {
  // A session read the next morning is a column of `05:40 AM` rows that belong to yesterday, and
  // two replies nine hours apart in one day read identically. The model line above the report and
  // the footer beside the turn's length are the two places the timestamp is the information, so
  // both print the date with its year and the time.
  const stamp = 1763000000000;
  const html = renderMessage({
    role: "assistant",
    provider: "p",
    model: "m",
    timestamp: stamp,
    content: [{ type: "text", text: "Done." }],
  }, { showTimestamp: true, entryId: "e1", turnDurationMs: 61000 });
  const year = new Date(stamp).toLocaleDateString("en", { year: "numeric" });
  const month = new Date(stamp).toLocaleDateString("en", { month: "short" });
  const day = new Date(stamp).toLocaleDateString("en", { day: "numeric" });

  const at = html.indexOf("message-assistant-model");
  const line = html.slice(at, html.indexOf("message-assistant-content"));
  assert.ok(at > 0, "the model line is there");
  for (const part of [month, day, year]) {
    assert.ok(line.includes(part), `the line above the report carries ${part} (${line.slice(0, 160)})`);
  }

  const footer = html.match(/class="message-meta"[^>]*>([^<]*)</);
  assert.ok(footer, "the footer carries a timestamp");
  for (const part of [month, day, year]) {
    assert.ok(footer[1].includes(part), `the footer stamp carries ${part} (${footer[1]})`);
  }
  assert.match(footer[1], /\d{1,2}:\d{2}/, `and the time, not only the date (${footer[1]})`);

  // The turn's length keeps its compact shape: it is a duration, not a moment.
  const duration = html.match(/class="message-turn-duration"[^>]*>([\s\S]*?)<\/span>/);
  assert.ok(duration && !duration[1].includes(year), "the length stays compact (${duration?.[1]})");
});

test("a tool card is neutral until its call has a final result, as pi's TUI pending box (upstream #2064)", () => {
  const block = { type: "toolCall", toolCallId: "call-bash-state", toolName: "bash", input: { command: "sleep 5" } };
  const message = { role: "assistant", provider: "anthropic", model: "claude-test", content: [block] };
  const stateOf = (props) => {
    const html = renderMessage(message, props);
    return {
      state: html.match(/data-tool-state="(\w+)"/)?.[1],
      cls: html.match(/class="tool-call-card([^"]*)"/)?.[1],
      html,
    };
  };
  const output = (isError) => ({ role: "toolResult", toolCallId: block.toolCallId, toolName: "bash", content: [{ type: "text", text: "out" }], isError });

  // No result yet and the run holds the call: a neutral pending band, never the
  // success green.
  const held = stateOf({ toolResults: new Map(), runningToolCallIds: new Set([block.toolCallId]), runActive: true, isLastRow: true });
  assert.equal(held.state, "pending", "no result yet");
  assert.match(held.cls, /is-pending/);
  assert.match(held.html, /class="tool-call-name"/, "the name is carried by the state class");

  // A shell's live output arrives as a partial result while the call still runs.
  const partial = stateOf({ toolResults: new Map([[block.toolCallId, output(false)]]), runningToolCallIds: new Set([block.toolCallId]) });
  assert.equal(partial.state, "pending", "a held call with a partial result is still running");
  assert.match(partial.cls, /is-pending/);

  // The live edge of an active run: no held set yet, but the row is the run's last.
  const liveEdge = stateOf({ toolResults: new Map(), runActive: true, isLastRow: true });
  assert.equal(liveEdge.state, "pending");

  // The call ended with a result: the finished (success) look.
  const done = stateOf({ toolResults: new Map([[block.toolCallId, output(false)]]) });
  assert.equal(done.state, "done");
  assert.equal(done.cls, "", "the finished card keeps the plain success class");

  // A failed call stays prominent.
  const failed = stateOf({ toolResults: new Map([[block.toolCallId, output(true)]]) });
  assert.equal(failed.state, "error");
  assert.match(failed.cls, /is-error/);

  // A call in a run that ended without it: pi runs none of those, so it is
  // aborted — distinguishable from both pending and failed.
  const aborted = stateOf({ toolResults: new Map(), runActive: false });
  assert.equal(aborted.state, "aborted");
  assert.match(aborted.cls, /is-aborted/);
});
