import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

/** A scratch agent dir with an extension tool and a skill, a project with an AGENTS.md. */
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-side-start-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const cwd = join(dir, "project");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "PROJECT-RULE\n");
  await mkdir(join(dir, "agent", "extensions"), { recursive: true });
  // Integration tests exercise session and Side Chat behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "agent", "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");
  await writeFile(join(dir, "agent", "extensions", "ext-tool.js"), `export default function (pi) {
  pi.registerTool({ name: "ext_tool", label: "ext", description: "demo", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
  pi.registerCommand("ext-cmd", { description: "demo", handler: async () => {} });
}
`);
  await mkdir(join(dir, "agent", "skills", "demo"), { recursive: true });
  await writeFile(join(dir, "agent", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: SKILL-MARK\n---\nBody\n");
  return { cwd, agentDir: join(dir, "agent"), sessionDir: join(dir, "sessions") };
}

function enableProviderCapture(t, directory) {
  const previousEnabled = process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
  const previousDirectory = process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
  process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS = "1";
  process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = directory;
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS;
    else process.env.PI_DESK_CAPTURE_PROVIDER_REQUESTS = previousEnabled;
    if (previousDirectory === undefined) delete process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR;
    else process.env.PI_DESK_PROVIDER_REQUEST_CAPTURE_DIR = previousDirectory;
  });
}

function fakeProviderStream(agent, dispatchProviderPayload) {
  return async (model, context) => {
    const tools = context.messages
      .filter((message) => message.role === "system")
      .flatMap((message) => message.toolsAdded ?? []);
    const payload = { model: model.id, messages: context.messages, tools };
    // Dispatch through the same handler registered for before_provider_request.
    // Do not assume a particular SDK StreamFn options callback shape here.
    dispatchProviderPayload(agent, payload, model, getCurrentSystemPrompt(context.messages));
    const stream = createAssistantMessageEventStream();
    stream.push({
      type: "done",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "capture complete" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      },
    });
    return stream;
  };
}

async function captureActualProviderRequest(session, captureDirectory) {
  const {
    getProviderRequestCapturePath,
    replaceProviderRequestStreamFunctionForTesting,
    dispatchProviderRequestCaptureForTesting,
  } = await jiti.import("./provider-request-capture.ts");
  const path = getProviderRequestCapturePath(session.sessionId, captureDirectory);
  // Snapshot the file length before prompting; automatic session titling may append
  // another provider request after the conversation's actual response.
  let previousRecordCount = 0;
  try {
    previousRecordCount = (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).length;
  } catch {
    // The first capture for this session creates the file.
  }
  session.inner.agent.state.model = {
    id: "capture-model",
    name: "Capture Model",
    api: "openai-completions",
    provider: "openai",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
  };
  replaceProviderRequestStreamFunctionForTesting(
    session.inner.agent,
    fakeProviderStream(session.inner.agent, dispatchProviderRequestCaptureForTesting),
  );
  const previousApiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "pi-desk-test-only-key";
  try {
    await session.inner.prompt("Capture this session's actual normalized provider request.");
  } finally {
    if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousApiKey;
  }
  // Return the first provider payload produced by this prompt, not a later title request.
  const records = (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const capturedRequest = records.slice(previousRecordCount).find((record) => record.stage === "provider-payload");
  assert.ok(capturedRequest, "the prompt must produce a provider-payload capture");
  return capturedRequest;
}

const tool = (name) => ({ name, description: name, parameters: { type: "object", properties: {} } });

/** A parent as pi leaves it: its tools recorded in a system message, a user turn and a reply. */
function parentSession({ cwd, sessionDir }, tools, pin) {
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: "system", content: "parent prompt", toolsAdded: tools.map(tool), timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  if (pin) manager.appendCustomEntry("pi-web:tool-selection", { version: 1, tools: pin });

  // Persist the exact provider-visible tool delta in the fixture. This avoids relying
  // on SessionManager's message normalization when testing branch manifest recovery.
  const sessionFile = manager.getSessionFile();
  const lines = readFileSync(sessionFile, "utf8").trimEnd().split("\n");
  const systemLine = lines.findIndex((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.type === "message" && entry.message?.role === "system";
    } catch {
      return false;
    }
  });
  assert.notEqual(systemLine, -1, "fixture must contain its system message");
  const systemEntry = JSON.parse(lines[systemLine]);
  systemEntry.message.toolsAdded = tools.map(tool);
  lines[systemLine] = JSON.stringify(systemEntry);
  writeFileSync(sessionFile, lines.join("\n") + "\n");
  return sessionFile;
}

async function startSide(t, parentFile) {
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const side = createSideSession(parentFile);
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());
  return { side, session };
}

test("a side chat preserves the parent's complete provider-visible tool manifest", async (t) => {
  const dirs = await scratch(t);
  const { SIDE_BOUNDARY_TEXT } = await jiti.import("./side-session.ts");
  const parentTools = ["read", "bash", "edit", "write", "ext_tool"];
  const { session } = await startSide(t, parentSession(dirs, parentTools));

  const activeTools = session.inner.getActiveToolNames();
  const registeredTools = session.inner.getAllTools().map((item) => item.name);
  // The host gateway is added from the live runtime rather than the persisted coding-tool manifest.
  assert.deepEqual(activeTools.filter((name) => name !== "run_unsandboxed"), parentTools);
  assert.ok(parentTools.every((name) => registeredTools.includes(name)));
  assert.ok(registeredTools.includes("run_unsandboxed"), "the host gateway is registered separately from the parent's coding-tool manifest");
  // Everything else stays: extensions loaded, AGENTS.md and skills in the prompt.
  assert.ok(session.inner.resourceLoader.getExtensions().extensions.some((extension) => extension.commands.has("ext-cmd")));
  const prompt = session.inner.systemPrompt;
  assert.match(prompt, /PROJECT-RULE/);
  assert.match(prompt, /SKILL-MARK/);
  assert.equal(prompt.includes(SIDE_BOUNDARY_TEXT), false, "the boundary is a message, not the prompt");
  assert.equal(session.inner.agent.state.messages.at(-1).content, SIDE_BOUNDARY_TEXT);
  assert.equal(session.isChatOnly(), false);
});

test("a side chat of a Read-only parent has no shell", async (t) => {
  const dirs = await scratch(t);
  const pin = ["read", "grep", "find", "ls"];
  const { session } = await startSide(t, parentSession(dirs, pin, pin));
  const activeTools = session.inner.getActiveToolNames().filter((name) => name !== "run_unsandboxed");
  const registeredTools = session.inner.getAllTools().map((item) => item.name);
  assert.deepEqual(activeTools.sort(), [...pin].sort());
  assert.ok(pin.every((name) => registeredTools.includes(name)));
  assert.ok(!activeTools.some((name) => ["bash", "powershell", "edit", "write"].includes(name)), "read-only Side Chat must not activate shell or write tools");
});

test("Side Chat inherits the tool selection at its selected branch, not a later branch's pin", async (t) => {
  const dirs = await scratch(t);
  const pin = ["read", "grep", "find", "ls"];
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendMessage({ role: "system", content: "parent prompt", toolsAdded: ["read", "bash", "edit"].map(tool), timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  const earlierAnswer = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  manager.appendCustomEntry("pi-web:tool-selection", { version: 1, tools: pin });
  manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const laterAnswer = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "second answer" }], timestamp: Date.now() });

  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const earlierSide = createSideSession(manager.getSessionFile(), earlierAnswer);
  const earlierStart = await startRpcSession(earlierSide.sessionId, earlierSide.path, undefined);
  t.after(() => earlierStart.session.shutdown());
  assert.deepEqual(earlierStart.session.inner.getActiveToolNames().filter((name) => name !== "run_unsandboxed").sort(), ["bash", "edit", "read"]);

  const laterSide = createSideSession(manager.getSessionFile(), laterAnswer);
  const laterStart = await startRpcSession(laterSide.sessionId, laterSide.path, undefined);
  t.after(() => laterStart.session.shutdown());
  assert.deepEqual(
    laterStart.session.inner.getActiveToolNames().filter((name) => name !== "run_unsandboxed").sort(),
    [...pin].sort(),
  );
});

test("a side chat of a Chat-only parent stays Chat only, with the parent's exact prompt", async (t) => {
  const dirs = await scratch(t);
  const { SIDE_BOUNDARY_TEXT } = await jiti.import("./side-session.ts");
  const { session } = await startSide(t, parentSession(dirs, [], []));
  assert.equal(session.isChatOnly(), true);
  assert.deepEqual(session.inner.getActiveToolNames(), []);
  assert.equal(session.inner.systemPrompt.includes(SIDE_BOUNDARY_TEXT), false);
  assert.equal(session.inner.agent.state.messages.at(-1).content, SIDE_BOUNDARY_TEXT);
});

test("a side chat's first prompt names it, and only that one", async (t) => {
  const dirs = await scratch(t);
  const { SIDE_SESSION_NAME } = await jiti.import("./session-family.ts");
  const { session } = await startSide(t, parentSession(dirs, ["read", "bash", "edit", "write"]));
  const name = () => session.inner.sessionManager.getSessionName();
  assert.equal(name(), SIDE_SESSION_NAME);
  // With no model the prompt itself fails, past where it names the chat.
  await session.send({ type: "prompt", message: "/not-a-name" }).catch(() => {});
  assert.equal(name(), SIDE_SESSION_NAME);
  await session.send({ type: "prompt", message: "why did it fail?\nsee the log" }).catch(() => {});
  assert.equal(name(), "why did it fail?");
  await session.send({ type: "prompt", message: "a later question" }).catch(() => {});
  assert.equal(name(), "why did it fail?");
});

test("a side chat pins the parent's immutable prompt snapshot when its branch is created", async (t) => {
  const dirs = await scratch(t);
  const {
    readEffectiveSystemPromptSnapshot,
    readEffectiveSystemPromptSnapshotByReference,
    readEffectiveSystemPromptSnapshotReference,
    writeEffectiveSystemPromptSnapshot,
  } = await jiti.import("./effective-system-prompt.ts");
  const { readSideRelation } = await jiti.import("./side-session.ts");
  const captureDirectory = join(dirs.cwd, "..", "provider-captures");
  enableProviderCapture(t, captureDirectory);
  const parentFile = parentSession(dirs, ["read", "bash", "edit", "write"]);
  const parentManager = SessionManager.open(parentFile);
  const parentId = parentManager.getSessionId();
  const parentUserEntryId = parentManager.getBranch().find(
    (entry) => entry.type === "message" && entry.message.role === "user",
  )?.id;
  const originalPrompt = "PARENT-EXACT-SYSTEM-PROMPT\n<project_context>Project A</project_context>";
  writeEffectiveSystemPromptSnapshot(parentId, originalPrompt, dirs.cwd, {
    branchAnchorId: parentUserEntryId,
  });
  const parentSnapshotId = readEffectiveSystemPromptSnapshotReference(parentId);
  assert.match(parentSnapshotId, /^[a-f0-9]{64}$/);

  const { createSideSession } = await jiti.import("./session-fork.ts");
  const side = createSideSession(parentFile);
  const sideEntries = SessionManager.open(side.path).getBranch();
  const relation = readSideRelation(sideEntries);
  assert.equal(relation.parentSessionId, parentId);
  assert.equal(relation.parentSystemPromptSnapshotId, parentSnapshotId);
  assert.equal(readEffectiveSystemPromptSnapshotByReference(parentId, relation.parentSystemPromptSnapshotId), originalPrompt);

  // Advance the parent pointer after the side branch has been created but before it is opened.
  writeEffectiveSystemPromptSnapshot(parentId, "UPDATED-PARENT-PROMPT", dirs.cwd);
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());

  const capturedRequest = await captureActualProviderRequest(session, captureDirectory);
  assert.equal(
    capturedRequest.systemPrompt,
    originalPrompt,
    "Side Chat must send the immutable inherited prompt to the provider, even when the parent pointer changes",
  );
  assert.equal(readEffectiveSystemPromptSnapshot(session.sessionId), originalPrompt);
  assert.equal(
    readEffectiveSystemPromptSnapshotByReference(parentId, relation.parentSystemPromptSnapshotId),
    originalPrompt,
    "the immutable parent reference survives a later parent prompt update",
  );
});


test("Side Chat prefers the captured provider prompt anchored in the selected branch", async (t) => {
  const dirs = await scratch(t);
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendMessage({ role: "system", content: "transcript prompt", timestamp: Date.now() });
  const userEntryId = manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });

  const parentId = manager.getSessionId();
  const providerPrompt = "EXACT PROVIDER PROMPT AFTER EXTENSION REWRITE";
  const {
    readEffectiveSystemPromptSnapshotByReference,
    writeEffectiveSystemPromptSnapshot,
  } = await jiti.import("./effective-system-prompt.ts");
  writeEffectiveSystemPromptSnapshot(parentId, providerPrompt, dirs.cwd, {
    branchAnchorId: userEntryId,
  });

  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { readSideRelation } = await jiti.import("./side-session.ts");
  const side = createSideSession(manager.getSessionFile());
  const relation = readSideRelation(SessionManager.open(side.path).getBranch());

  assert.ok(relation?.parentSystemPromptSnapshotId);
  assert.equal(
    readEffectiveSystemPromptSnapshotByReference(parentId, relation.parentSystemPromptSnapshotId),
    providerPrompt,
    "provider-captured prompt should take precedence over the stale transcript prompt",
  );
});

test("Side Chat pins the selected branch prompt without changing the parent's latest snapshot", async (t) => {
  const dirs = await scratch(t);
  const {
    readEffectiveSystemPromptSnapshot,
    readEffectiveSystemPromptSnapshotByReference,
    readEffectiveSystemPromptSnapshotReference,
    writeEffectiveSystemPromptSnapshot,
  } = await jiti.import("./effective-system-prompt.ts");
  const { readSideRelation } = await jiti.import("./side-session.ts");
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const parentFile = parentSession(dirs, ["read", "bash", "edit", "write"]);
  const parentId = SessionManager.open(parentFile).getSessionId();
  writeEffectiveSystemPromptSnapshot(parentId, "NEWER-PROMPT-FROM-ANOTHER-BRANCH", dirs.cwd);
  const latestId = readEffectiveSystemPromptSnapshotReference(parentId);

  const side = createSideSession(parentFile);
  const relation = readSideRelation(SessionManager.open(side.path).getBranch());
  assert.ok(relation?.parentSystemPromptSnapshotId);
  assert.equal(
    readEffectiveSystemPromptSnapshotByReference(parentId, relation.parentSystemPromptSnapshotId),
    "parent prompt",
    "the pinned snapshot must come from the selected branch transcript",
  );
  assert.equal(readEffectiveSystemPromptSnapshotReference(parentId), latestId);
  assert.equal(readEffectiveSystemPromptSnapshot(parentId), "NEWER-PROMPT-FROM-ANOTHER-BRANCH");
});

test("Side Chat falls back to its copied branch prompt, not a later parent snapshot", async (t) => {
  const dirs = await scratch(t);
  const {
    readEffectiveSystemPromptSnapshot,
    readEffectiveSystemPromptSnapshotReference,
    writeEffectiveSystemPromptSnapshot,
  } = await jiti.import("./effective-system-prompt.ts");
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const parentFile = parentSession(dirs, ["read", "bash", "edit", "write"]);
  const parentId = SessionManager.open(parentFile).getSessionId();
  writeEffectiveSystemPromptSnapshot(parentId, "PARENT-PROMPT-AT-FORK", dirs.cwd);
  const side = createSideSession(parentFile);
  const pinnedId = readEffectiveSystemPromptSnapshotReference(parentId);
  assert.ok(pinnedId, "the side chat must pin an immutable parent snapshot");
  writeEffectiveSystemPromptSnapshot(parentId, "PARENT-PROMPT-AFTER-FORK", dirs.cwd);

  const pinnedFile = join(
    dirname(dirs.cwd),
    "agent",
    "pi-desk",
    "effective-system-prompts",
    "versions",
    pinnedId + ".json",
  );
  await rm(pinnedFile, { force: true });

  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());
  assert.equal(readEffectiveSystemPromptSnapshot(session.sessionId), "parent prompt");
});

test("Side Chat never substitutes another branch's latest prompt when its selected history has no prompt", async (t) => {
  const dirs = await scratch(t);
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendMessage({ role: "user", content: "history without a system prompt", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  const parentId = manager.getSessionId();
  const parentFile = manager.getSessionFile();
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const side = createSideSession(parentFile);

  const { writeEffectiveSystemPromptSnapshot, readEffectiveSystemPromptSnapshot } =
    await jiti.import("./effective-system-prompt.ts");
  writeEffectiveSystemPromptSnapshot(parentId, "PROMPT-FROM-ANOTHER-BRANCH", dirs.cwd);

  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());

  assert.notEqual(session.inner.systemPrompt, "PROMPT-FROM-ANOTHER-BRANCH");
  assert.equal(
    readEffectiveSystemPromptSnapshot(side.sessionId),
    null,
    "a prompt from an unrelated parent branch must not be persisted as this Side Chat's inherited prompt",
  );
});

test("provider-payload baselines keep shared system sections before project-specific instructions", async (t) => {
  const dirs = await scratch(t);
  const projectB = join(dirs.cwd, "..", "project-b");
  const captureDirectory = join(dirs.cwd, "..", "provider-captures");
  await mkdir(projectB, { recursive: true });
  await writeFile(join(projectB, "AGENTS.md"), "PROJECT-B-ONLY-RULE\n");
  await writeFile(join(dirs.cwd, "AGENTS.md"), "PROJECT-A-ONLY-RULE\n");
  // The Context Mode section a real conversation carries is written by an extension at
  // before_agent_start; write one so the provider prompt holds the shared section that
  // must be moved. Code mode's section is written by the built-in codemode extension only
  // while its tool is active and something is reachable from scripts, so register one
  // script-only tool (as an MCP server's tools are) and turn the tool on with the very
  // setting the app's Code mode switch writes (Settings › Code mode "always" = global
  // defaultTools "+codemode").
  await writeFile(join(dirs.agentDir, "extensions", "shared-section-scope.js"), `export default function (pi) {
  pi.registerTool({
    name: "scripted_notes",
    label: "scripted_notes",
    description: "search the notes",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    exposure: "codemode",
    async execute() {
      return { content: [{ type: "text", text: "noted" }], details: {} };
    },
  });
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.context_mode = "<context_mode>\\nCONTEXT-MODE-SHARED-RULE\\n</context_mode>";
  });
}
`);
  await writeFile(join(dirs.agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }) + "\n");
  enableProviderCapture(t, captureDirectory);

  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const a = await startRpcSession("prefix-project-a", "", dirs.cwd);
  const b = await startRpcSession("prefix-project-b", "", projectB);
  t.after(() => a.session.shutdown());
  t.after(() => b.session.shutdown());

  const requestA = await captureActualProviderRequest(a.session, captureDirectory);
  const requestB = await captureActualProviderRequest(b.session, captureDirectory);
  const promptA = getCurrentSystemPrompt(requestA.providerPayload.messages);
  const promptB = getCurrentSystemPrompt(requestB.providerPayload.messages);
  assert.equal(requestA.systemPrompt, promptA);
  assert.equal(requestB.systemPrompt, promptB);
  let common = 0;
  while (common < promptA.length && common < promptB.length && promptA[common] === promptB[common]) common += 1;

  assert.ok(common > 1000, `expected a substantial shared provider-facing prefix, got ${common} characters`);
  for (const [label, prompt] of [["A", promptA], ["B", promptB]]) {
    const projectInstructions = prompt.indexOf("<project_instructions");
    assert.ok(projectInstructions >= 0, `project ${label}: the provider prompt carries the project instructions`);
    const contextMode = prompt.indexOf("<context_mode>");
    const codeMode = prompt.indexOf("<codemode>");
    assert.ok(contextMode >= 0, `project ${label}: the provider prompt carries the Context Mode section`);
    assert.ok(codeMode >= 0, `project ${label}: the provider prompt carries the Code mode section`);
    assert.ok(contextMode < codeMode, `project ${label}: <context_mode> must render before <codemode>`);
    assert.ok(codeMode < projectInstructions, `project ${label}: <codemode> must precede <project_instructions>`);
    assert.ok(
      prompt.includes("</codemode>\n\n<project_context>"),
      `project ${label}: the moved sections must end directly at the project instructions section`,
    );
  }
  assert.match(promptA, /PROJECT-A-ONLY-RULE/);
  assert.match(promptB, /PROJECT-B-ONLY-RULE/);
  assert.ok(promptA.indexOf("PROJECT-A-ONLY-RULE") >= common);
  assert.ok(promptB.indexOf("PROJECT-B-ONLY-RULE") >= common);
  assert.notEqual(requestA.systemPromptSha256, requestB.systemPromptSha256);
  assert.equal(requestA.role, "branch");
  assert.equal(requestB.role, "branch");
});

test("Branch in New Chat, Side Chat and Evaluator capture their provider-facing prompts and runtime identity", async (t) => {
  const dirs = await scratch(t);
  const captureDirectory = join(dirs.cwd, "..", "provider-captures");
  enableProviderCapture(t, captureDirectory);
  const { startRpcSession, getRpcSessionInfos } = await jiti.import("./rpc-manager.ts");
  const { createBranchedSessionFromManager, createEvaluatorSessionBranch, createSideSession } = await jiti.import("./session-fork.ts");
  const { readEffectiveSystemPromptSnapshot } = await jiti.import("./effective-system-prompt.ts");

  const workerStart = await startRpcSession("provider-baseline-worker", "", dirs.cwd);
  const worker = workerStart.session;
  t.after(() => worker.shutdown());
  await captureActualProviderRequest(worker, captureDirectory);
  const workerFile = worker.inner.sessionManager.getSessionFile();

  const branchManager = SessionManager.open(workerFile, dirname(workerFile));
  const branchPath = createBranchedSessionFromManager(branchManager, branchManager.getLeafId());
  assert.ok(branchPath, "the normal Branch in New Chat SDK operation must create a branch file");
  const branchStart = await startRpcSession(branchManager.getSessionId(), branchPath, undefined);
  const branch = branchStart.session;
  t.after(() => branch.shutdown());
  const branchRequest = await captureActualProviderRequest(branch, captureDirectory);

  const sideRef = createSideSession(workerFile);
  const sideStart = await startRpcSession(sideRef.sessionId, sideRef.path, undefined);
  const side = sideStart.session;
  t.after(() => side.shutdown());
  const sideRequest = await captureActualProviderRequest(side, captureDirectory);

  const evaluatorBranch = createEvaluatorSessionBranch(
    workerFile,
    worker.inner.sessionManager.getLeafId(),
    worker.sessionId,
    "Evaluator · blocked",
  );
  const evaluatorStart = await startRpcSession(evaluatorBranch.sessionId, evaluatorBranch.path, dirs.cwd);
  const evaluator = evaluatorStart.session;
  t.after(() => evaluator.shutdown());
  const evaluatorRequest = await captureActualProviderRequest(evaluator, captureDirectory);

  assert.equal(branchRequest.role, "branch");
  assert.equal(sideRequest.role, "side-chat");
  assert.equal(evaluatorRequest.role, "evaluator");
  for (const request of [branchRequest, sideRequest, evaluatorRequest]) {
    assert.equal(request.stage, "provider-payload");
    assert.ok(request.providerPayloadSha256.length === 64);
    assert.ok(Array.isArray(request.providerPayload.messages));
  }
  assert.equal(readEffectiveSystemPromptSnapshot(worker.sessionId), branchRequest.systemPrompt);
  assert.equal(readEffectiveSystemPromptSnapshot(side.sessionId), sideRequest.systemPrompt);
  assert.equal(sideRequest.systemPrompt, branchRequest.systemPrompt, "Side Chat must send the exact parent system prompt");
  assert.equal(evaluatorRequest.systemPrompt, branchRequest.systemPrompt, "Evaluator must send the exact worker system prompt");
  assert.deepEqual(sideRequest.providerPayload.tools, branchRequest.providerPayload.tools, "Side Chat must preserve the parent branch's provider-facing tool definitions");
  assert.deepEqual(sideRequest.toolNames, branchRequest.toolNames, "Side Chat must preserve the parent branch's tool manifest");
  const branchConversationMessages = branchRequest.providerPayload.messages.filter((message) => message.role !== "system");
  const sideConversationMessages = sideRequest.providerPayload.messages.filter((message) => message.role !== "system");
  let sharedMessagePrefix = 0;
  while (sharedMessagePrefix < branchConversationMessages.length
    && sharedMessagePrefix < sideConversationMessages.length
    && JSON.stringify(branchConversationMessages[sharedMessagePrefix]) === JSON.stringify(sideConversationMessages[sharedMessagePrefix])) {
    sharedMessagePrefix += 1;
  }
  assert.ok(sharedMessagePrefix >= 2, "Branch in New Chat and Side Chat must retain the inherited conversation-message prefix");
  assert.deepEqual(evaluatorRequest.toolNames, branchRequest.toolNames,
    "One-shot evaluator fork preserves the normal branch tool manifest");
  assert.equal(sideRequest.runtimeId, branchRequest.runtimeId, "Side Chat must reuse the same per-project ModelRuntime");
  assert.equal(evaluatorRequest.runtimeId, branchRequest.runtimeId, "Evaluator must reuse the live worker ModelRuntime");
  assert.ok(branchRequest.messages.length > 0 && sideRequest.messages.length > 0 && evaluatorRequest.messages.length > 0);

  // A one-shot evaluator is a fresh branch copy, not a persistent evaluator session
  // with a live exact-prompt getter.
  assert.notEqual(evaluator.sessionId, worker.sessionId);
  assert.notEqual(evaluator.sessionId, branch.sessionId);

  // Output appended after the relation marker must not make the live evaluator
  // disappear from its worker's sidebar family.
  evaluator.inner.sessionManager.appendCustomEntry("test-output", { text: "x".repeat(128 * 1024) });
  const evaluatorInfo = getRpcSessionInfos().find((info) => info.id === evaluator.sessionId);
  assert.equal(evaluatorInfo?.relation?.kind, "evaluator");
  assert.equal(evaluatorInfo?.relation?.parentSessionId, worker.sessionId);
});

test("a side chat's tools stay fixed and it cannot be forked", async (t) => {
  const dirs = await scratch(t);
  const { setRpcSessionTools } = await jiti.import("./rpc-manager.ts");
  const { side, session } = await startSide(t, parentSession(dirs, ["read", "bash", "edit", "write"]));
  await assert.rejects(setRpcSessionTools(side.sessionId, side.path, ["read", "edit"]), /fixed when it is forked/);
  assert.deepEqual(session.inner.getActiveToolNames().filter((name) => name !== "run_unsandboxed"), ["read", "bash", "edit", "write"]);
  await assert.rejects(session.send({ type: "clone" }), /cannot be forked/);
  await assert.rejects(session.send({ type: "fork", entryId: "x" }), /cannot be forked/);
});

test("broken side metadata is refused, never reopened with the parent's tools", async (t) => {
  const dirs = await scratch(t);
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession, setRpcSessionTools } = await jiti.import("./rpc-manager.ts");
  const side = createSideSession(parentSession(dirs, ["read", "bash", "edit", "write"]));
  const lines = (await readFile(side.path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  lines[1].data = { version: 2 };
  await writeFile(side.path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  await assert.rejects(startRpcSession(side.sessionId, side.path, undefined), /Invalid side chat metadata/);
  await assert.rejects(setRpcSessionTools(side.sessionId, side.path, ["read", "edit"]), /fixed when it is forked/);
});
