import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

// ADR 0007: a side chat loads pi-web's `codemode` built-in, where a normal session loads
// all three, so a Code mode parent's request shapes stay the same (under
// `codemode.mode: "only"` the direct tools' declarations are hidden), and its scripts
// call tools through pi's pipeline, where the side chat's allow-list bounds them as it
// bounds direct ones. No MCP: `tool-search` and `mcp` are never created here.

/** A scratch agent dir whose settings turn Code mode on, and a project. */
async function scratch(t, codemode) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-side-codemode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  await mkdir(join(dir, "agent"), { recursive: true });
  await writeFile(join(dir, "agent", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], ...(codemode ? { codemode } : {}) }));
  const cwd = join(dir, "project");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "note.txt"), "NOTE-TEXT\n");
  return { cwd, sessionDir: join(dir, "sessions") };
}

const tool = (name) => ({ name, description: name, parameters: { type: "object", properties: {} } });

/** A parent as pi leaves it: its loadout recorded in a system message, a user turn and a reply. */
function parentFile({ cwd, sessionDir }, tools) {
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: "system", content: "parent prompt", toolsAdded: tools.map(tool), timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  return manager.getSessionFile();
}

async function startSide(t, parentFilePath) {
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const side = createSideSession(parentFilePath);
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  t.after(() => session.shutdown());
  const faux = fauxProvider({ models: [{ id: "faux-side-codemode" }] });
  session.inner.modelRuntime.registerNativeProvider(faux.provider);
  await session.inner.setModel(faux.getModel("faux-side-codemode"));
  return { session, faux };
}

const toolResults = (session) => session.inner.messages.filter((message) => message.role === "toolResult");
const textOf = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
const declaredAtHead = (request) => (request.messages[0].toolsAdded ?? []).map((item) => item.name);

test("a Code mode parent's side chat declares only codemode under mode \"only\", and its scripts run the side chat's tools", async (t) => {
  const dirs = await scratch(t, { mode: "only" });
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write", "codemode"]);
  const { session, faux } = await startSide(t, parentFilePath);

  const names = session.inner.getAllTools().map((item) => item.name);
  assert.deepEqual(names.slice().sort(), ["bash", "codemode", "read"]);
  assert.ok(session.inner.getActiveToolNames().includes("codemode"), "codemode is activated");

  let request;
  faux.setResponses([
    (context) => {
      request = structuredClone(context);
      return fauxAssistantMessage([fauxToolCall("codemode", { code: [
        "const text = await tools.read({ path: \"note.txt\" });",
        "let write = \"ran\";",
        "try { await tools.write({ path: \"out.txt\", content: \"x\" }); } catch (error) { write = error.message; }",
        "return { text, write };",
      ].join("\n") }, { id: "call-script" })], { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.send({ type: "prompt", message: "run a script" });
  await session.inner.agent.waitForIdle();

  // The parent's shape survives where it can: the side chat's active direct tools
  // (its allow-list holds the rest out of the registry) are the declarations codemode
  // hides under "only", and codemode declares in the head.
  assert.deepEqual(declaredAtHead(request).slice().sort(), ["codemode", "edit", "write"]);
  const [script] = toolResults(session);
  assert.ok(script, "the script ran");
  assert.equal(script.isError, false, textOf(script));
  const returned = JSON.parse(script.content.at(-1).text);
  assert.match(returned.text, /NOTE-TEXT/, "the allowed tool ran through the script");
  assert.ok(returned.write !== "ran", "the side chat does not run write");
  assert.equal(existsSync(join(dirs.cwd, "out.txt")), false);
});

test("a Code mode parent's side chat under mode \"on\" declares the loadout and runs its scripts", async (t) => {
  const dirs = await scratch(t);
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write", "codemode"]);
  const { session, faux } = await startSide(t, parentFilePath);

  assert.ok(session.inner.getActiveToolNames().includes("codemode"));
  let request;
  faux.setResponses([
    (context) => {
      request = structuredClone(context);
      return fauxAssistantMessage([fauxToolCall("codemode", { code: "return { text: await tools.read({ path: \"note.txt\" }) };" }, { id: "call-script" })], { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.send({ type: "prompt", message: "run a script" });
  await session.inner.agent.waitForIdle();

  // Nothing is hidden in the default mode; the head carries the parent's recorded loadout.
  assert.deepEqual(declaredAtHead(request).slice().sort(), ["bash", "codemode", "edit", "read", "write"]);
  const [script] = toolResults(session);
  assert.equal(script.isError, false, textOf(script));
  assert.match(JSON.parse(script.content.at(-1).text).text, /NOTE-TEXT/);
});

test("a side chat of a parent without Code mode has no codemode and no MCP", async (t) => {
  const dirs = await scratch(t, { mode: "only" });
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write"]);
  const { session } = await startSide(t, parentFilePath);

  assert.deepEqual(session.inner.getAllTools().map((item) => item.name).sort(), ["bash", "read"]);
  assert.equal(session.inner.getActiveToolNames().includes("codemode"), false);
  assert.equal(session.inner.getAllTools().some((item) => item.name.startsWith("mcp__")), false);
});

test("a side chat's script run ends with the session: shutdown resolves while it runs", async (t) => {
  const dirs = await scratch(t, { mode: "only" });
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write", "codemode"]);
  const { createSideSession } = await jiti.import("./session-fork.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const side = createSideSession(parentFilePath);
  const { session } = await startRpcSession(side.sessionId, side.path, undefined);
  const faux = fauxProvider({ models: [{ id: "faux-side-codemode-abort" }] });
  session.inner.modelRuntime.registerNativeProvider(faux.provider);
  await session.inner.setModel(faux.getModel("faux-side-codemode-abort"));
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.bash({ command: \"sleep 30\" });" }, { id: "call-sleep" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.send({ type: "prompt", message: "sleep" });
  // Give the script a moment to reach the shell call, then end the session with the run in it.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const shutdown = session.shutdown();
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 20_000);
    timer.unref?.();
  });
  const winner = await Promise.race([shutdown.then(() => "shutdown"), timeout]);
  assert.equal(winner, "shutdown", "shutdown ended the run and its script");
  await shutdown;
});