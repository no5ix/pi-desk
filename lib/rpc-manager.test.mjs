import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");

test("RPC refuses a malformed subagent resource snapshot instead of reopening it as normal", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-corrupt-subagent-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  try {
    for (const parentSessionId of ["parent", null]) {
      const manager = SessionManager.create(root, sessionDir);
      manager.appendMessage({ role: "user", content: "delegated task", timestamp: Date.now() });
      manager.appendCustomEntry("pi-web:subagent", {
        version: 1,
        parentSessionId,
        parentSessionPath: "/tmp/parent.jsonl",
        parentToolCallId: "call",
        profile: "general-purpose",
        description: "corrupt",
        task: "task",
        runInBackground: false,
        createdAt: new Date().toISOString(),
        resourceSnapshot: {
          version: 1,
          appendSystemPrompt: [],
          tools: "read",
          loadSkills: false,
          loadExtensions: false,
        },
      });
      await assert.rejects(
        startRpcSession(manager.getSessionId(), manager.getSessionFile(), undefined),
        /Invalid subagent resource snapshot/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startRpcSession refuses a session file that is not on disk instead of opening a ghost", async () => {
  // Pi's SessionManager.open mints a brand-new session (new id, new timestamp) at an absent
  // explicit path. A stale path-cache entry — a chat that flushed nothing and whose wrapper
  // idled out — names such a path, and the minted anonymous session wears an old filename:
  // the Send Later run answered in it and the sidebar hid it as run output. Opening by file
  // means the file exists; "create" goes through the empty-path branch.
  const root = await mkdtemp(join(tmpdir(), "pi-web-ghost-open-"));
  try {
    const ghost = join(root, "2026-12-15T04-13-14-562Z_ghost-session.jsonl");
    await assert.rejects(
      startRpcSession("ghost-session", ghost, root),
      /Session not found/,
    );
    assert.equal(existsSync(ghost), false, "the refused open created no file at the ghost path");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("normal sessions load the Read-only MCP policy with the built-ins", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("only normal sessions load the codemode, tool-search, and mcp built-ins", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // Subagent, chat-only and Sentinel sessions withhold the shared built-ins. A one-shot
  // evaluator fork uses the ordinary session path; side chats use their dedicated built-in below.
  assert.match(
    startupSource,
    /const builtins = subagentResources \|\| chatOnly \|\| isSentinel\s*\? undefined\s*: await createPiWebBuiltinExtensions\(\{\s*agentDir,?\s*\}\);/,
  );
  assert.doesNotMatch(startupSource, /const builtins = [^;]*isSupervisorEvaluator/);
  assert.match(
    startupSource,
    /createSubagentMcpExtensions\(\{[\s\S]*?codemode: subagentResources\.codemode === true,/,
  );
  // Spread into the chat-workspace and normal-session factories, never the chat-only or
  // subagent branches. Side chats inherit their parent's tools and prompt instead of a
  // separate side-chat built-in set.
  assert.equal(startupSource.match(/\.\.\.\(builtins\?\.extensions \?\? \[\]\)/g)?.length, 2);
  assert.match(startupSource, /isSideChat && sideRelation\?\.parentToolNames/);
  assert.match(startupSource, /inheritedSideSystemPrompt/);
  assert.ok(
    startupSource.indexOf("...(builtins?.extensions") > startupSource.indexOf("systemPrompt: chatWorkspacePrompt(chatFilesEnabled)"),
  );
  // The Read-only policy for MCP tools rides along with the MCP extension.
  assert.match(startupSource, /\.\.\.\(builtins\?\.extensions \?\? \[\]\),\s*createReadOnlyMcpPolicyExtension\(\),/);
  // The wrapper connects the host's servers before a prompt starts a run.
  assert.match(startupSource, /const mcpHost = builtins\?\.mcpHost \?\? subagentMcp\?\.mcpHost;/);
  assert.match(startupSource, /\.\.\.\(mcpHost \? \{ mcpHost \} : \{\}\),/);
});

test("built-in subagents persist their selected resource policy", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(subagentSource, /SessionManager\.create\(parent\.cwd, undefined, \{ parentSession: parent\.sessionFile \}\)/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_META_TYPE/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_RESULT_TYPE/);
  assert.match(subagentSource, /dependencies\.registerSession\(inner, \{/);
  assert.match(subagentSource, /const childExtensionLoaderOptions = subagentExtensionLoaderOptions\([\s\S]*?\{ \.\.\.profile, mcp: mcpEnabled \}/);
  assert.match(subagentSource, /loadSkills: profile\.loadSkills/);
  assert.match(subagentSource, /\.\.\.subagentToolOptions\(\{ tools: activeTools, allExtensionTools, mcp: mcpEnabled \}\)/);
  assert.match(subagentSource, /withSubagentExtensionTools\(profile\.tools, extensionToolNames\)/);
  assert.match(subagentSource, /resourceSnapshot:/);
  assert.match(startupSource, /readSubagentSessionResources\(/);
  assert.match(startupSource, /resourceLoaderOptions: subagentResources/);
  assert.match(startupSource, /appendSystemPrompt: subagentResources\.appendSystemPrompt/);
  // The loader options are built from the persisted snapshot into a shared variable (spread into
  // both the plain options and the plugin-merge below), so the pin matches the call, not the spread.
  assert.match(startupSource, /subagentExtensionLoaderOptions\(subagentResources[,)]/);
  assert.match(startupSource, /loadSkills: subagentResources\.loadSkills/);
  assert.match(startupSource, /\? subagentToolOptions\(\{[\s\S]*?\.\.\.subagentResources/);
  assert.match(startupSource, /\["run_unsandboxed"\]/);
  assert.match(source, /createSubagentController\(/);
  assert.match(source, /suppressCompletionNotifications: true/);
  assert.match(source, /suppressCompletionNotifications: Boolean\(subagentResources\)/);
  assert.match(startupSource, /createSubagentExtension\([\s\S]*?SUBAGENT_CONTROLLER\.extensionRuntime,[\s\S]*?\(\) => listSubagentProfiles\(sessionCwd\),[\s\S]*?isBuiltInSubagentsEnabled/);
  // The generic plugin pipeline applies the preference directly to the loaded result.
  assert.match(startupSource, /preferPiWebSubagentExtension\(base\)/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  // The session list is answered from disk when the runtime is not; a snapshot of nothing is the
  // honest news, so the getter is reached only through the runtime gate.
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: runtimeList\.ok\s*\?\s*getCompletionNotificationSuppressedRpcSessionIds\(\)/);
});

test("awaiting-input snapshots expose the running sessions parked on a blocking dialog", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const wrapperSource = source.slice(
    source.indexOf("isAwaitingInput()"),
    source.indexOf("evictIfDiskAhead", source.indexOf("isAwaitingInput()")),
  );
  const snapshotSource = source.slice(
    source.indexOf("export function getAwaitingInputRpcSessionIds"),
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
  );

  // A parked run is still running; only the methods the TUI waits on count, so a
  // notify or a status update never reads as awaiting input.
  assert.match(wrapperSource, /if \(!this\.isRunning\(\)\) return false;/);
  assert.match(wrapperSource, /for \(const request of this\.pendingUiRequests\.values\(\)\) \{\s*if \(isBlockingExtensionUiRequest\(request as unknown as ExtensionUiRequest\)\) return true;/);
  // The registry holds wrappers built before a hot reload, so the predicate is asked through the
  // one guard that answers false for a wrapper missing the method.
  assert.match(snapshotSource, /if \(sessionStateFlag\(session, \(\) => session\.isAwaitingInput\(\)\)\) ids\.add\(session\.sessionId \|\| sessionId\)/);
  // The sidebar's badge and its session-list fallback read the same poll.
  assert.match(runningRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /awaitingInputSessionIds: runtimeList\.ok \? getAwaitingInputRpcSessionIds\(\) : \[\]/);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /thinkingLevel: initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message" && entry\.message\.role !== "system"\)/,
  );
  assert.match(startupSource, /const initial = hasExistingMessages/);
  assert.match(startupSource, /getLatestModelChange\(branch as unknown as SessionEntry\[\]\)/);
  assert.match(startupSource, /model: startupModel/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.doesNotMatch(startupSource, /sessionManager\.buildSessionContext\(\)/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const routeSource = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const eventRouteSource = await readFile(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url), "utf8");
  const autoNameRouteSource = await readFile(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url), "utf8");

  assert.equal((startupSource.match(/SessionManager\.open\(/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
});

test("RPC wrapper avoids per-chunk idle maintenance", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  beginExtensionBinding"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
});

test("RPC wrapper isolates event listener failures", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const emitSource = source.slice(
    source.indexOf("  private emit(event: AgentEvent)"),
    source.indexOf("  private resetIdleTimer"),
  );

  assert.match(emitSource, /for \(const listener of this\.listeners\)/);
  assert.match(emitSource, /try \{\s*listener\(event\);/);
  assert.match(emitSource, /catch \(error\)/);
});

test("normal session teardown paths use graceful extension shutdown", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const deleteRouteSource = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const trustRouteSource = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "clone"'),
  );
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );
  const replacementShutdownSource = source.slice(
    source.indexOf("  private async shutdownAfterSessionReplacement"),
    source.indexOf("  async send("),
  );

  assert.match(idleSource, /this\.shutdown\(\)/);
  assert.match(replacementShutdownSource, /await this\.shutdown\(\)/);
  assert.match(forkSource, /shutdownAfterSessionReplacement\("fork"\)/);
  assert.match(cloneSource, /shutdownAfterSessionReplacement\("clone"\)/);
  // The runtime is the process that holds the wrapper, so a delete asks *it* for the graceful
  // extension shutdown (each subagent of the conversation included) before the file is unlinked.
  assert.match(deleteRouteSource, /await shutdownRuntimeSession\(id\);/);
  assert.match(deleteRouteSource, /await shutdownRuntimeSession\(deletedId\);/);
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone copies the requested leaf into a child session", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(cloneSource, /typeof command\.leafId === "string"/);
  assert.match(cloneSource, /branchHasAssistant/);
  assert.match(cloneSource, /createBranchedSessionFromManager\(sourceManager, leafId\)/);
  assert.match(cloneSource, /cacheSessionPath\(newSessionId, clonedPath\)/);
  assert.match(cloneSource, /invalidateSessionListCache\(\)/);
  assert.match(cloneSource, /return \{ cancelled: false, newSessionId \}/);
});

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), selectedEntryId);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("fork before the first message persists a reopenable message-free child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const settingsEntryId = manager.appendModelChange("test", "test-model");
  const firstEntryId = manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
    getBranch: () => [],
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: firstEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;

    const forked = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forked.getHeader().parentSession, sourceFile);
    assert.equal(forked.getLeafId(), settingsEntryId);
    assert.deepEqual(forked.getEntries(), [manager.getEntry(settingsEntryId)]);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

function assistantFixture(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("fork and fork_branch copy finished entries while the source keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-running-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const firstAssistantId = manager.appendMessage(assistantFixture("first response"));
  // The turn the agent is still running: its user message is already on disk.
  const runningUserId = manager.appendMessage({ role: "user", content: "running prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  const forkedFiles = [];
  let disposed = false;
  let shutdownEvents = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const forked = await wrapper.send({ type: "fork", entryId: runningUserId });
    const branched = await wrapper.send({ type: "fork_branch", entryId: firstAssistantId });
    const sessions = await SessionManager.list(root, sessionDir);
    for (const result of [forked, branched]) {
      const info = sessions.find((session) => session.id === result.newSessionId);
      assert.ok(info);
      forkedFiles.push(info.path);
      const child = SessionManager.open(info.path, sessionDir);
      assert.equal(child.getHeader().parentSession, sourceFile);
      assert.equal(child.getLeafId(), firstAssistantId);
      assert.deepEqual(child.getEntries().map((entry) => entry.id), [firstUserId, firstAssistantId]);
    }

    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(manager.getLeafId(), runningUserId);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    for (const file of forkedFiles) await unlink(file);
    await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork refuses a running shell command and a source not yet written to disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-unsaved-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  // pi 0.99 writes the file at the first user message. Remove it to exercise
  // the missing-on-disk error without relying on the old flush behavior.
  const userId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  await unlink(sourceFile);
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: true,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );

    inner.isBashRunning = false;
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /has not been saved yet/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /has not been saved yet/,
    );
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual(await readdir(sessionDir), []);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("session replacement rejects active work and clone writes one reopenable child", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");

  const sourceFile = manager.getSessionFile();
  let clonedFile;
  let releaseModelRefresh;
  let signalModelRefresh;
  const modelRefreshStarted = new Promise((resolve) => { signalModelRefresh = resolve; });
  const modelRefreshHeld = new Promise((resolve) => { releaseModelRefresh = resolve; });
  let releaseShutdown;
  let signalShutdown;
  const shutdownStarted = new Promise((resolve) => { signalShutdown = resolve; });
  const shutdownHeld = new Promise((resolve) => { releaseShutdown = resolve; });
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.("started");
    }),
    modelRuntime: {
      getModel: () => undefined,
      refresh: async () => {
        signalModelRefresh();
        await modelRefreshHeld;
      },
    },
    extensionRunner: {
      emit: async () => {
        signalShutdown();
        await shutdownHeld;
        throw new Error("fixture shutdown failure");
      },
    },
    agent: { state: {} },
    // The wrapper's send path subscribes for the compaction-start early ack; the SDK always
    // provides subscribe, so the fixture carries it (this test never calls start()).
    subscribe: () => () => {},
    dispose() {},
  });

  try {
    const modelChange = wrapper.send({ type: "set_model", provider: "test", modelId: "missing" });
    await modelRefreshStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Cannot clone while another session command is running/,
    );
    releaseModelRefresh();
    await assert.rejects(modelChange, /Model not found/);

    await wrapper.send({ type: "prompt", message: "keep this run active" });
    await assert.rejects(
      wrapper.send({ type: "clone", leafId: cloneLeafId }),
      /Cannot clone while the session is running/,
    );
    assert.ok(finishPrompt);
    finishPrompt();
    await new Promise((resolve) => setImmediate(resolve));

    const firstClone = wrapper.send({ type: "clone", leafId: cloneLeafId });
    await shutdownStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Session is being copied to a new session/,
    );
    let shutdownErrorLog = "";
    const originalConsoleError = console.error;
    console.error = (...args) => { shutdownErrorLog = args.join(" "); };
    let result;
    try {
      releaseShutdown();
      result = await firstClone;
    } finally {
      console.error = originalConsoleError;
    }
    assert.match(shutdownErrorLog, /clone succeeded, but source session shutdown failed/);

    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    clonedFile = clonedInfo.path;

    const cloned = SessionManager.open(clonedFile, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);
  } finally {
    wrapper.destroy();
    if (clonedFile) await unlink(clonedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("clone cancels an assistant-free branch without creating a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
    getBranch: () => [],
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  assert.match(source, /initialModel: \{ provider, modelId \}/);
  assert.match(source, /thinkingLevel: explicitThinkingLevel/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_model"/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_thinking_level"/);
  assert.match(source, /model: state\.model/);
  assert.match(source, /thinkingLevel: state\.thinkingLevel/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const newRoute = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    // The new-session route may fire the prompt concurrently with get_state; the
    // rule is the accepted/not-accepted mark, not the await form of the send.
    assert.match(source, /await [\w.]*\.send\(|const promptResult = [\w.]*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.match(source, /commandType === "prompt" && !promptAccepted/);
  }
});

test("exact prompts are sent through before_agent_start instead of the SDK prompt state", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  // Pi 0.86 replays agent.state.systemPrompt from the transcript: assigning it throws,
  // and the loop's request context no longer carries a systemPrompt field.
  assert.doesNotMatch(source, /state\.systemPrompt =/);
  assert.doesNotMatch(source, /prepareNextTurnWithContext/);
  assert.doesNotMatch(subagentSource, /state\.systemPrompt =/);
  assert.match(startupSource, /const exactSystemPromptExtension = createExactSystemPromptExtension\(\(\) => exactSystemPromptRef\.current\?\.\(\)\)/);
  assert.match(startupSource, /exactSystemPromptRef\.current = exactSystemPrompt;/);
  assert.match(
    startupSource,
    /\.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS,[\s\S]*?extensionFactories: \[exactSystemPromptExtension\]/,
  );
  // The chat prompt also says whether the task manager's tool is loaded for the folder, so a
  // locked chat answers a background-task request with the switch the user can reach.
  // noContextFiles and the chat systemPrompt now sit in the same options object with the plugin /
  // built-in extension-path spread between them, so the pin no longer requires them adjacent.
  assert.match(startupSource, /noContextFiles: true,[\s\S]*?systemPrompt: chatWorkspacePrompt\(chatFilesEnabled, \{ folder: chatFolder, unlocked: chatUnlocked, backgroundTasks: /);
  // Subagent projection now composes exact prompts and preloads in the shared binding;
  // actual provider input is covered in subagent-skills.integration.test.mjs.
  assert.match(startupSource, /\.\.\.skillsBinding!\.loaderOptions/);
  assert.match(subagentSource, /\.\.\.skillsBinding\.loaderOptions/);
  assert.match(promptSource, /preflightResult: \(\) => acceptPreflight\(\),/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("RPC session startup never writes the global model defaults", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // A model picked for one chat is session-scoped, as in the TUI. Saving a
  // default is its own request (PUT /api/models/default).
  assert.doesNotMatch(startupSource, /setDefaultModelAndProvider\(|setDefaultThinkingLevel\(/);
  assert.doesNotMatch(source, /startup-preferences/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("headless theme supplies Pi 0.84's required background fallback", async () => {
  // Upstream moved the headless theme into lib/extension-ui-theme.ts (v0.15).
  const source = await readFile(new URL("./extension-ui-theme.ts", import.meta.url), "utf8");
  assert.match(source, /\{ selectedBg: "" \} as ThemeArgs\[1\]/);
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.inner\.reload\(\)/);
  assert.match(reloadSource, /await this\.inner\.reload\(\);[\s\S]*?invalidateModelsCache\(\)/);
});

test("normal sessions restore persisted tool selections before loading resources", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const registrationSource = source.slice(
    source.indexOf("function registerRpcWrapper"),
    source.indexOf("const SUBAGENT_CONTROLLER"),
  );

  assert.match(startupSource, /readSessionToolSelection\(sessionEntries\)/);
  assert.match(
    startupSource,
    /const pinnedToolNames = chatWorkspace\s*\?\s*undefined\s*:\s*subagentResources\?\.tools \?\? persistedToolNames\s*\?\?\s*\(isSideChat \? sideRelation\?\.parentToolNames : undefined\)\s*\?\?\s*requestedToolNames/,
  );
  assert.match(startupSource, /!chatWorkspace && !subagentResources && persistedToolNames === undefined && requestedToolNames !== undefined/);
  assert.match(startupSource, /appendSessionToolSelection\(sessionManager, requestedToolNames\)/);
  assert.ok(startupSource.indexOf("const chatOnly") < startupSource.indexOf("createAgentSessionServices("));
  assert.match(
    startupSource,
    /chatOnly\s*\?\s*\{\s*\.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS/,
  );
  // ADR 0006: the codemode, tool-search and mcp built-ins load under their CLI
  // names (builtin:<name>) through createPiWebBuiltinExtensions, with the
  // per-session MCP host deciding which servers connect.
  assert.match(
    startupSource,
    /createPiWebBuiltinExtensions\(\{\s*agentDir,?\s*\}\)/,
  );
  assert.match(startupSource, /const trustReloadOptions = subagentResources[\s\S]*?subagentLoadsResources[\s\S]*?chatOnly \|\| chatWorkspace\s*\? undefined\s*: projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(registrationSource, /if \(!wrapper\.isChatOnly\(\)\) wrapper\.beginExtensionBinding\(\)/);
});

test("crossing the Chat-only boundary persists and rebuilds the wrapper", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const switchSource = source.slice(
    source.indexOf("export async function setRpcSessionTools"),
    source.indexOf("export function getRunningRpcSessionIds"),
  );

  assert.match(switchSource, /!hasCurrentResourcePolicy\s*\|\| existing\.isChatOnly\(\) !== \(toolNames\.length === 0\)/);
  assert.match(switchSource, /appendSessionToolSelection\(existing\.inner\.sessionManager, toolNames\)/);
  assert.match(switchSource, /await existing\.shutdown\(\)/);
  assert.match(switchSource, /__recreate__\$\{randomUUID\(\)\}/);
  assert.match(switchSource, /sessionId: started\.realSessionId/);
});

test("a subagent wrapper settles its turn when its run settles, once", () => {
  const settled = [];
  let listener;
  const inner = {
    sessionId: "child",
    sessionFile: "/tmp/child.jsonl",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => undefined },
    extensionRunner: {},
    agent: { state: {} },
    // The real AgentSession always carries getContextUsage; the wrapper's idle-compaction check
    // (run from every agent event) reads it, and a machine whose settings enable auto-compaction
    // reaches the call. A fake without it is an incomplete AgentSession stand-in.
    getContextUsage: () => undefined,
    subscribe: (next) => { listener = next; return () => {}; },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner, { onDirectTurnSettled: (aborted) => settled.push(aborted) });

  try {
    wrapper.start();
    listener({ type: "agent_start" });
    inner.isStreaming = true;
    listener({ type: "agent_settled", aborted: false });
    // `agent_settled` says this run is over; what is still running (a steer, a compaction,
    // the queued next task) does not hold the finished one back.
    assert.deepEqual(settled, [false]);
    inner.isStreaming = false;
    listener({ type: "agent_settled", aborted: false });
    // Only a run counts: a second settle with no run behind it reports nothing.
    assert.deepEqual(settled, [false]);
    listener({ type: "agent_start" });
    listener({ type: "agent_settled", aborted: true });
    assert.deepEqual(settled, [false, true]);
  } finally {
    wrapper.destroy();
  }
});


test("Background Tasks uses the generic runtime API gateway without disabling session sandbox policy when Sentinel is off", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /resolveBackgroundTasksExtension/,
    "Background Tasks must not have a plugin-specific path resolver in session loading");
  assert.doesNotMatch(source, /const backgroundTasksSource =/,
    "the manual Background Tasks source selection is removed");
  assert.match(source, /resolveSessionPluginExtensionPaths/,
    "the normal SDK discovery plan supplies both execution environments");
  const section = source;
  assert.match(section, /createPluginWorkerProxyExtension\(\{[\s\S]*?getRuntimeApiGateway: \(\) => unsandboxedApiState\.getGateway\(\)/,
    "the generic plugin worker must receive the runtime API gateway");
  assert.match(section, /registry\.registerSession\(pluginWorkerSessionId/,
    "the plugin worker must retain its owning session executor");
  assert.match(section, /permissionSettings: \{[\s\S]*?mode: SANDBOX_MODE_STRICT/,
    "the plugin worker must retain the strict session sandbox policy");
  assert.match(source, /const gatewayOnlyPluginPaths = pluginWorkerProxy \?\s*pluginExtensionPlan\.unsandboxedPaths : \[\]/,
    "host plugin copies are gateway-only only while a worker exists, without a Background Tasks exception");
  assert.match(source, /const sessionEventBus = createEventBus/,
    "host extensions share a generic tracked session event bus");
  assert.match(source, /\.\.\.\(sentinelEnabled \? \{ requestSentinelApproval:[\s\S]*?requestSentinelPermission\(sessionSandbox\.ownerSessionId, request\) \} : \{\}\)/,
    "Sentinel approval remains conditional without disabling executor-local commands");
});


test("idle prompt admission releases at agent_start so a later Send Later steer is not blocked by generation", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  const listeners = new Set();
  const pending = [];
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt(_message, options) {
      let resolve;
      const completion = new Promise((done) => { resolve = done; });
      pending.push({ options, resolve });
      if (pending.length === 1) {
        // Model an SDK build where the run-start callback is the first observable
        // acceptance signal; the prompt promise remains pending for generation.
        inner.isStreaming = true;
        for (const listener of [...listeners]) listener({ type: "agent_start" });
      } else {
        // A prompt submitted during streaming is accepted when queued as a steer.
        options.preflightResult?.("queued");
      }
      return completion;
    },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    await wrapper.send({ type: "prompt", message: "first Send Later message", streamingBehavior: "steer" });
    const second = wrapper.send({
      type: "prompt",
      message: "second Send Later message",
      streamingBehavior: "steer",
    });
    await second;
    assert.equal(pending.length, 2, "the second steer must reach Pi before the first generation settles");
    assert.equal(pending[1].options.streamingBehavior, "steer");
  } finally {
    for (const item of pending) item.resolve();
    wrapper.destroy();
  }
});
