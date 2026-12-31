import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { CODE_NAVIGATION_SYSTEM_PROMPT } = await jiti.import("./code-navigation-guidance.ts");
const { SANDBOX_FIRST_EXECUTION_GUIDANCE } = await jiti.import("./sandbox/execution-guidance.ts");

/** An exact-prompt child's prompt is what the SDK composes from the profile body: the body, the
 *  code-navigation guidance and the sandbox-first execution guidance (lib/subagent-prompt.ts:37). */
const exactPrompt = (body) => `${body}\n\n${CODE_NAVIGATION_SYSTEM_PROMPT}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}`;
const exec = promisify(execFile);

/**
 * A child in append mode assembles Pi's own prompt, so it must discover the project's context
 * files (global, ancestor, cwd) the way a normal session does: a child told to work on a task needs
 * the repository's rules. A child in a linked worktree discovers the rules of *its* checkout, since
 * that is the folder its tools run in. Chat-only and `prompt_mode: replace` children carry an exact
 * prompt and load none (#1849).
 */
async function createContextHarness(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-desk-subagent-context-")));
  const agentDir = join(root, "agent");
  const repoDir = join(root, "repo");
  const cwd = options.subdir ? join(repoDir, options.subdir) : repoDir;
  const worktreesDir = `${repoDir}-worktrees`;
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  t.after(() => rm(worktreesDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Default the per-session OS sandbox off in the isolated agent dir: these tests do not
  // run the trusted macOS child launcher, and the strict gate refuses to start without it.
  await import("node:fs").then(({ writeFileSync }) => writeFileSync(join(agentDir, "pi-desk-permissions.json"), JSON.stringify({ mode: "off", writableRoots: [], denyRead: [] }) + "\n"));
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    modelRuntime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  const { session: parentInner } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
    model: faux.getModel("faux-model"),
  });
  t.after(() => parentInner.dispose());

  const wrappers = new Map();
  const filePaths = new Map();
  const parent = {
    inner: parentInner,
    cwd,
    sessionFile: parentInner.sessionFile ?? join(agentDir, "parent.jsonl"),
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => {},
  };
  wrappers.set(parentInner.sessionId, parent);

  const controller = createSubagentController({
    getSession: (id) => wrappers.get(id),
    registerSession(inner, wrapperOptions) {
      const wrapper = new AgentSessionWrapper(inner, wrapperOptions);
      wrapper.start();
      if (!wrapper.isChatOnly()) wrapper.beginExtensionBinding();
      wrappers.set(inner.sessionId, wrapper);
      if (wrapper.sessionFile) filePaths.set(inner.sessionId, wrapper.sessionFile);
      t.after(async () => {
        if (wrapper.isAlive()) await wrapper.shutdown();
      });
      return wrapper;
    },
    reopenSession: async (id, sessionFile, options) => {
      const { session: reopened } = await startRpcSession(id, sessionFile, undefined, options ?? {});
      wrappers.set(id, reopened);
      t.after(async () => {
        if (reopened.isAlive()) await reopened.shutdown();
      });
      return reopened;
    },
    resolveSessionPath: async (id) => wrappers.get(id)?.sessionFile ?? filePaths.get(id) ?? null,
    invalidateSessionList() {},
    isBuiltInSubagentsEnabled: () => true,
  });

  /** The system prompt of the next model call, as the provider received it. */
  function captureNextPrompt(reply = "done") {
    let captured;
    faux.setResponses([(context) => {
      captured = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage([fauxText(reply)]);
    }]);
    return () => captured;
  }

  /** The whole next model call: the prompt the child sends and the messages beside it. */
  function captureNextRequest(reply = "done") {
    let captured;
    faux.setResponses([(context) => {
      captured = { system: getCurrentSystemPrompt(context.messages), messages: context.messages };
      return fauxAssistantMessage([fauxText(reply)]);
    }]);
    return () => captured;
  }

  const start = (profile, extra = {}) => controller.extensionRuntime.start({
    parentContext: { sessionManager: parentInner.sessionManager },
    parentToolCallId: `spawn-${profile}`,
    profile,
    task: "Inspect conventions.",
    description: `Run ${profile}`,
    ...extra,
  });

  return {
    agentDir,
    repoDir,
    cwd,
    faux,
    parent,
    parentInner,
    wrappers,
    controller,
    captureNextPrompt,
    captureNextRequest,
    start,
  };
}

test("append-mode subagents load global, ancestor and cwd context files, on spawn and on reopen (#1849)", async (t) => {
  const h = await createContextHarness(t, { subdir: "packages/web" });
  await writeFile(join(h.agentDir, "AGENTS.md"), "GLOBAL_AGENT_RULE_1849");
  await writeFile(join(h.agentDir, "APPEND_SYSTEM.md"), "GLOBAL_APPEND_SYSTEM_1849");
  await writeFile(join(h.repoDir, "AGENTS.md"), "MONOREPO_ROOT_RULE_1849");
  await writeFile(join(h.cwd, "CLAUDE.md"), "PACKAGE_CLAUDE_RULE_V1_1849");
  // Leave the package folder untrusted: context files still load, and the profile's
  // `appendSystemPrompt` still suppresses the folder's own APPEND_SYSTEM.md discovery.
  await mkdir(join(h.cwd, ".pi", "extensions"), { recursive: true });
  await writeFile(join(h.cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT_APPEND_SYSTEM_1849");
  // A `.pi/extensions` entry is what makes the folder trust-requiring, so the folder stays
  // untrusted: context files load in an untrusted project exactly as in a trusted one.
  await writeFile(join(h.cwd, ".pi", "extensions", "untrusted.ts"), "export default function () {}\n");

  const readSpawnPrompt = h.captureNextPrompt("explored");
  const completed = await (await h.start("explore")).completion;
  assert.equal(completed.status, "completed", completed.error);

  const spawnPrompt = readSpawnPrompt();
  const globalIndex = spawnPrompt.indexOf("GLOBAL_AGENT_RULE_1849");
  const rootIndex = spawnPrompt.indexOf("MONOREPO_ROOT_RULE_1849");
  const packageIndex = spawnPrompt.indexOf("PACKAGE_CLAUDE_RULE_V1_1849");
  assert.ok(globalIndex >= 0, "loads the global agentDir AGENTS.md");
  assert.ok(rootIndex > globalIndex, "loads the ancestor monorepo AGENTS.md after the global one");
  assert.ok(packageIndex > rootIndex, "loads the cwd's CLAUDE.md after the ancestor's");
  assert.ok(!spawnPrompt.includes("GLOBAL_APPEND_SYSTEM_1849"), "the profile's append replaces the global APPEND_SYSTEM.md");
  assert.ok(!spawnPrompt.includes("PROJECT_APPEND_SYSTEM_1849"), "the profile's append replaces the project APPEND_SYSTEM.md");

  // Context-file discovery is not a trust gate in pi (trust gates extensions, skills, settings
  // and MCP, never AGENTS.md / CLAUDE.md), so the child loads the same rules whatever its
  // `SettingsManager` reports; pi-desk's spawn builds one that defaults to trusted
  // (`SettingsManager.create`, and `projectTrustReloadOptions` only reloads for a profile that
  // loads resources trust gates). The assertions above are the behaviour: they hold here, and the
  // folder carries a `.pi/extensions` entry that a trust decision does gate.
  await h.wrappers.get(completed.sessionId).shutdown();

  // A reopen reads the files as they are now, not as the spawn snapshot recorded them.
  await writeFile(join(h.cwd, "CLAUDE.md"), "PACKAGE_CLAUDE_RULE_V2_1849");
  const readReopenPrompt = h.captureNextPrompt("resumed after reopen");
  const resumed = await h.controller.extensionRuntime.resume({
    parentContext: { sessionManager: h.parentInner.sessionManager },
    parentToolCallId: "resume-explore",
    sessionId: completed.sessionId,
    task: "Check the updated conventions.",
    description: "Check updated conventions",
  });
  assert.equal((await resumed.completion).status, "completed");

  const reopenPrompt = readReopenPrompt();
  assert.ok(reopenPrompt.includes("GLOBAL_AGENT_RULE_1849"));
  assert.ok(reopenPrompt.includes("MONOREPO_ROOT_RULE_1849"));
  assert.ok(reopenPrompt.includes("PACKAGE_CLAUDE_RULE_V2_1849"), "the reopened child reads the current file");
  assert.ok(!reopenPrompt.includes("PACKAGE_CLAUDE_RULE_V1_1849"));
  assert.ok(!reopenPrompt.includes("GLOBAL_APPEND_SYSTEM_1849"));
  assert.ok(!reopenPrompt.includes("PROJECT_APPEND_SYSTEM_1849"));
});

test("an isolated worktree child discovers context files from its own worktree (#1849)", async (t) => {
  const h = await createContextHarness(t);
  await writeFile(join(h.repoDir, "AGENTS.md"), "WORKTREE_COMMITTED_RULE_1849\n");
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Pi Desk Test"],
    ["add", "AGENTS.md"],
    ["commit", "-qm", "initial"],
  ]) {
    await exec("git", ["-C", h.repoDir, ...args]);
  }
  // Dirty the main checkout after the commit, so its copy differs from the linked worktree's.
  await writeFile(join(h.repoDir, "AGENTS.md"), "MAIN_UNCOMMITTED_RULE_1849\n");

  let spawnPrompt;
  let worktreePath;
  h.faux.setResponses([async (context) => {
    spawnPrompt = getCurrentSystemPrompt(context.messages);
    // Leave an untracked file before the turn ends, so the cleanup keeps the worktree for the reopen.
    await writeFile(join(worktreePath, "keep-worktree.txt"), "keep");
    return fauxAssistantMessage([fauxText("isolated done")]);
  }]);

  const execution = await h.start("general-purpose", {
    isolation: "worktree",
    task: "Run in an isolated worktree.",
    onUpdate: (run) => { worktreePath ??= run.worktreePath; },
  });
  const worktreeChild = h.wrappers.get(execution.run.sessionId);
  const completed = await execution.completion;
  assert.equal(completed.status, "completed", completed.error);
  assert.ok(spawnPrompt.includes("WORKTREE_COMMITTED_RULE_1849"), "the child read the committed rules of its own checkout");
  assert.ok(!spawnPrompt.includes("MAIN_UNCOMMITTED_RULE_1849"), "the child did not read the main checkout's dirty file");

  const sessionFile = worktreeChild.sessionFile;
  await worktreeChild.shutdown();

  await writeFile(join(completed.worktreePath, "AGENTS.md"), "WORKTREE_EDITED_RULE_1849\n");
  const { session: reopened } = await startRpcSession(completed.sessionId, sessionFile, undefined, { parentModelRuntime: h.parent.inner.modelRuntime });
  t.after(async () => {
    if (reopened.isAlive()) await reopened.shutdown();
  });
  await reopened.waitUntilReady();

  const readReopenPrompt = h.captureNextPrompt("reopened isolated");
  await reopened.inner.prompt("Check the worktree rules again.");
  const reopenPrompt = readReopenPrompt();
  assert.ok(reopenPrompt.includes("WORKTREE_EDITED_RULE_1849"), "the reopened worktree child reads its worktree's current rules");
  assert.ok(!reopenPrompt.includes("MAIN_UNCOMMITTED_RULE_1849"));
});

test("chat-only and replace-mode children keep their exact prompt and load no context files (#1849)", async (t) => {
  const h = await createContextHarness(t);
  await writeFile(join(h.agentDir, "AGENTS.md"), "GLOBAL_MUST_NOT_LOAD_1849");
  await writeFile(join(h.agentDir, "SYSTEM.md"), "GLOBAL_SYSTEM_FILE_1849");
  await writeFile(join(h.cwd, "AGENTS.md"), "PROJECT_MUST_NOT_LOAD_1849");
  await writeFile(join(h.cwd, "CLAUDE.md"), "CLAUDE_MUST_NOT_LOAD_1849");

  const profiles = {
    "chat-reviewer": ["tools: none", "load_skills: false", "load_extensions: false"],
    "replace-worker": ["tools: read", "load_skills: false", "load_extensions: false", "prompt_mode: replace"],
  };
  for (const [name, frontmatter] of Object.entries(profiles)) {
    await writeFile(join(h.agentDir, "agents", `${name}.md`), [
      "---",
      `description: ${name}.`,
      ...frontmatter,
      "---",
      `EXACT_${name.toUpperCase().replace(/-/g, "_")}_1849`,
    ].join("\n"));
  }

  for (const [profile, expectedPrompt] of [
    ["chat-reviewer", "EXACT_CHAT_REVIEWER_1849"],
    ["replace-worker", "EXACT_REPLACE_WORKER_1849"],
  ]) {
    await t.test(profile, async (st) => {
      const readSpawnPrompt = h.captureNextPrompt("first");
      const completed = await (await h.start(profile)).completion;
      assert.equal(completed.status, "completed", completed.error);
      assert.equal(readSpawnPrompt(), exactPrompt(expectedPrompt), "the prompt is the profile body with the code-navigation and sandbox-first sections");

      const child = h.wrappers.get(completed.sessionId);
      assert.deepEqual(child.inner.resourceLoader.getAgentsFiles().agentsFiles, [], "no context files loaded");
      assert.equal(child.inner.resourceLoader.getSystemPrompt(), undefined, "Pi's own prompt is not assembled");
      const sessionFile = child.sessionFile;
      await child.shutdown();

      if (profile === "chat-reviewer") {
        // Also cover snapshots written before `exactSystemPrompt` was persisted.
        const raw = await readFile(sessionFile, "utf8");
        const legacy = raw.split("\n").filter(Boolean).map((line) => {
          const entry = JSON.parse(line);
          if (entry.customType === "pi-web:subagent") delete entry.data.resourceSnapshot.exactSystemPrompt;
          return JSON.stringify(entry);
        }).join("\n") + "\n";
        await writeFile(sessionFile, legacy);
      }

      const { session: reopened } = await startRpcSession(completed.sessionId, sessionFile, undefined, { parentModelRuntime: h.parent.inner.modelRuntime });
      st.after(async () => {
        if (reopened.isAlive()) await reopened.shutdown();
      });
      await reopened.waitUntilReady();
      assert.deepEqual(reopened.inner.resourceLoader.getAgentsFiles().agentsFiles, []);
      assert.equal(reopened.inner.resourceLoader.getSystemPrompt(), undefined);

      const readReopenPrompt = h.captureNextPrompt("second");
      await reopened.inner.prompt("Inspect again.");
      // A snapshot that persisted `exactSystemPrompt` keeps the spawn composition; a legacy
      // snapshot (the chat profile above, rewritten without it) has no sections to restore: the
      // reopen fallback (lib/rpc-manager.ts:8418) resolves the exact prompt from the profile body.
      const expectedReopen = profile === "chat-reviewer" ? expectedPrompt : exactPrompt(expectedPrompt);
      assert.equal(readReopenPrompt(), expectedReopen, "a reopened child keeps its exact prompt");
      await reopened.shutdown();
    });
  }
});

/**
 * `inherit_context: true` copies the parent's conversation for the child. The copy is the parent's
 * latest turns (its system prompt, its context files and its old bulk are not the child's context),
 * and an exact-prompt child — Chat only or `prompt_mode: replace` — receives it with the task, since
 * its prompt is the profile body alone and never reads `appendSystemPrompt` (#2005).
 */
test("inherit_context reaches the child with the parent's latest turn in append and replace mode (#2005)", async (t) => {
  for (const [name, mode, size] of [
    ["append-short", "append", 100],
    ["append-long", "append", 120_000],
    ["replace-short", "replace", 100],
    ["replace-long", "replace", 120_000],
  ]) {
    await t.test(name, async (st) => {
      const h = await createContextHarness(st);
      // Replace mode still loads no context files when it inherits the parent's conversation.
      await writeFile(join(h.cwd, "AGENTS.md"), "CWD_AGENTS_RULE_2005");
      await writeFile(join(h.agentDir, "agents", "probe.md"), [
        "---",
        "description: Context inheritance probe.",
        "tools: read",
        "load_skills: false",
        "load_extensions: false",
        "inherit_context: true",
        `prompt_mode: ${mode}`,
        "---",
        "PROFILE_MARKER_2005",
      ].join("\n"));
      const marker = `LATEST_USER_${name}`;
      // The parent's own prompt (its context files, tool schemas) is never part of the copy.
      h.parentInner.sessionManager.appendMessage({
        role: "system", content: `PARENT_SYSTEM_${"x".repeat(size)}`, timestamp: Date.now(),
      });
      h.parentInner.sessionManager.appendMessage({
        role: "user", content: [{ type: "text", text: `OLD_USER_${"y".repeat(size)}` }], timestamp: Date.now(),
      });
      h.parentInner.sessionManager.appendMessage({
        role: "user", content: [{ type: "text", text: marker }], timestamp: Date.now(),
      });

      const readRequest = h.captureNextRequest();
      const execution = await h.start("probe", { description: name });
      const result = await execution.completion;
      assert.equal(result.status, "completed", result.error);
      const request = readRequest();
      assert.ok(request, "the faux provider receives the child's request");
      // The copy sits in exactly one channel: the appended prompt, or the child's first user message.
      const inherits = (system, messages) => {
        const inSystem = system.includes(marker);
        const inConversation = JSON.stringify(messages.filter((message) => message.role !== "system")).includes(marker);
        assert.equal(inSystem, mode === "append", `${name}: append mode carries the copy in the appended prompt`);
        assert.equal(inConversation, mode === "replace", `${name}: an exact prompt carries the copy with the task`);
      };
      const sent = JSON.stringify(request.messages);
      assert.ok(sent.includes(marker), "the parent's latest user message reaches the child");
      assert.ok(!sent.includes("PARENT_SYSTEM_"), "the parent's system messages are left out");
      assert.equal(sent.includes("Parent context truncated"), size > 1_000);
      assert.equal(sent.includes("OLD_USER_"), size <= 1_000, "over the budget the oldest message is cut, not the newest");
      inherits(request.system, request.messages);
      if (mode === "replace") {
        assert.equal(request.system, exactPrompt("PROFILE_MARKER_2005"), "the exact prompt stays the profile body with the SDK's sections");
        assert.ok(!sent.includes("CWD_AGENTS_RULE_2005"));
      } else {
        assert.ok(request.system.includes("CWD_AGENTS_RULE_2005"));
      }

      const child = h.wrappers.get(result.sessionId);
      const sessionFile = child.sessionFile;
      await child.shutdown();

      // A reopened child keeps the inheritance it was built with: an exact-prompt child reads the
      // copy from its own conversation, the appended one from its snapshot — never from a re-read
      // of a parent whose conversation has moved on.
      const { session: reopened } = await startRpcSession(result.sessionId, sessionFile, undefined, { parentModelRuntime: h.parent.inner.modelRuntime });
      st.after(async () => {
        if (reopened.isAlive()) await reopened.shutdown();
      });
      await reopened.waitUntilReady();
      const readReopenRequest = h.captureNextRequest("reopened");
      await reopened.inner.prompt("Continue from the context you were given.");
      const reopenRequest = readReopenRequest();
      assert.ok(JSON.stringify(reopenRequest.messages).includes(marker), "the reopened child still has the inherited turn");
      if (mode === "replace") {
        assert.equal(reopenRequest.system, exactPrompt("PROFILE_MARKER_2005"), "a reopened exact-prompt child keeps its prompt, sections included");
      }
      inherits(reopenRequest.system, reopenRequest.messages);
      await reopened.shutdown();
    });
  }
});
