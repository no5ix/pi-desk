import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

const { readSideRelation } = await jiti.import("./side-session.ts");

// ADR 0007 as it stands after 8932dc9c1 (a Side Chat uses the normal capability model) and
// dcf31c1b2 (the fork persists the inherited manifest on the side relation): a side chat
// starts from the parent’s provider-visible tool manifest, so a Code mode parent’s request
// shapes stay the same (under `codemode.mode: "only"` the direct tools’ declarations are
// hidden), and its scripts call tools through pi’s pipeline, bounded by the side chat’s
// active list - not by the registry, which the SDK fills with every built-in, and not by
// an MCP set (none is configured here).

/** A scratch agent dir whose settings turn Code mode on, and a project. */
async function scratch(t, codemode) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-side-codemode-"));
  // A session started from this agent dir can flush one last write after `shutdown()` resolves;
  // under the suite's concurrency that lands between rm's readdir and its rmdir, which fails the
  // test with ENOTEMPTY on a directory that is empty a beat later. Bounded retries ride it out.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  await mkdir(join(dir, "agent"), { recursive: true });
  await writeFile(join(dir, "agent", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], ...(codemode ? { codemode } : {}) }));
  // The isolated agent dir defaults the per-session OS sandbox off: integration tests do not
  // run the trusted macOS child launcher, and the strict gate refuses to start without it.
  await writeFile(join(dir, "agent", "pi-desk-permissions.json"), JSON.stringify({ mode: "off", writableRoots: [], denyRead: [] }) + "\n");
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
  return { session, faux, side };
}

const toolResults = (session) => session.inner.messages.filter((message) => message.role === "toolResult");
const textOf = (message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
const declaredAtHead = (request) => (request.messages[0].toolsAdded ?? []).map((item) => item.name);

/** The relation the fork stamps on the side file: what the side chat inherits (dcf31c1b2). */
const sideRelation = (sidePath) => readSideRelation(readFileSync(sidePath, "utf8").trimEnd().split("\n").slice(1).map((line) => JSON.parse(line)));
/** What the side chat can call of a manifest: the manifest as its own active list runs it. */
const activeFromManifest = (session, manifest) => manifest.filter((name) => session.inner.getActiveToolNames().includes(name));

/** The session id in a JSONL session file’s header. */
const sessionIdOf = (path) => JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]).id;

test("a Code mode parent's side chat declares only codemode under mode \"only\", and its scripts run the side chat's tools", async (t) => {
  const dirs = await scratch(t, { mode: "only" });
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write", "codemode"]);
  const { session, faux, side } = await startSide(t, parentFilePath);

  const names = session.inner.getAllTools().map((item) => item.name);
  // 8932dc9c1 gives a Side Chat the normal capability model, so the registry is no longer
  // cut to it: getAllTools() keeps every built-in the SDK registers (powershell, grep).
  // The contract is the manifest the fork stamps (dcf31c1b2) and the active list it starts
  // the session from.
  const manifest = ["read", "bash", "edit", "write", "codemode"];
  assert.ok(names.includes("powershell") && names.includes("grep"), "the registry stays unfiltered");
  const relation = sideRelation(side.path);
  assert.deepEqual(relation.parentToolNames, manifest);
  assert.equal(relation.parentSessionId, sessionIdOf(parentFilePath), "the relation points at the session it forks");
  assert.deepEqual(activeFromManifest(session, manifest), manifest);
  assert.ok(session.inner.getActiveToolNames().includes("codemode"), "codemode is activated");

  let request;
  faux.setResponses([
    (context) => {
      request = structuredClone(context);
      return fauxAssistantMessage([fauxToolCall("codemode", { code: [
        "const text = await tools.read({ path: \"note.txt\" });",
        "let powershell = \"ran\";",
        "try { await tools.powershell({ command: \"Write-Output hi\" }); } catch (error) { powershell = error.message; }",
        "let write = \"ran\";",
        "try { await tools.write({ path: \"out.txt\", content: \"x\" }); } catch (error) { write = error.message; }",
        "return { text, powershell, write };",
      ].join("\n") }, { id: "call-script" })], { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
  await session.send({ type: "prompt", message: "run a script" });
  await session.inner.agent.waitForIdle();

  // 8932dc9c1 hides the direct tools’ declarations under "only" for every session, so the
  // head carries codemode alone; the parent’s manifest survives on the relation, and
  // codemode’s script allow-list is the side chat’s active list.
  assert.deepEqual(declaredAtHead(request), ["codemode"]);
  const [script] = toolResults(session);
  assert.ok(script, "the script ran");
  assert.equal(script.isError, false, textOf(script));
  const returned = JSON.parse(script.content.at(-1).text);
  assert.match(returned.text, /NOTE-TEXT/, "a tool in the manifest runs through the script");
  // The allow-list is the side chat’s active list: a tool the parent never had stays out of
  // the script even though the registry registers it.
  assert.ok(returned.powershell !== "ran", "the side chat refuses a tool its parent never had");
  assert.match(returned.powershell, /powershell/);
  // 8932dc9c1 dropped the read-mostly cut: the parent’s write is inherited and runs.
  assert.equal(returned.write, "ran", textOf(script));
  assert.equal(existsSync(join(dirs.cwd, "out.txt")), true);
});

test("a Code mode parent's side chat under mode \"on\" declares the loadout and runs its scripts", async (t) => {
  const dirs = await scratch(t);
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write", "codemode"]);
  const { session, faux, side } = await startSide(t, parentFilePath);

  // dcf31c1b2: the fork stamps the parent’s provider-visible manifest on the relation and
  // the side chat starts from it, codemode included.
  const manifest = ["read", "bash", "edit", "write", "codemode"];
  assert.deepEqual(sideRelation(side.path).parentToolNames, manifest);
  assert.deepEqual(activeFromManifest(session, manifest), manifest);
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

  // Nothing is hidden under mode "on": the head declares the side chat’s active list, and it
  // opens with the parent’s recorded loadout (8932dc9c1 restored it, dcf31c1b2 carries it),
  // the host’s own built-ins following.
  assert.deepEqual(declaredAtHead(request).slice(0, manifest.length), manifest);
  const [script] = toolResults(session);
  assert.equal(script.isError, false, textOf(script));
  assert.match(JSON.parse(script.content.at(-1).text).text, /NOTE-TEXT/);
});

test("a side chat of a parent without Code mode has no codemode and no MCP", async (t) => {
  const dirs = await scratch(t, { mode: "only" });
  const parentFilePath = parentFile(dirs, ["read", "bash", "edit", "write"]);
  const { session, side } = await startSide(t, parentFilePath);

  // dcf31c1b2: the manifest the fork stamps is the parent’s - no codemode. 8932dc9c1 leaves
  // the registry unfiltered, so getAllTools() is not the side chat’s tool set: the relation
  // manifest and the active list are.
  const manifest = ["read", "bash", "edit", "write"];
  assert.deepEqual(sideRelation(side.path).parentToolNames, manifest);
  assert.deepEqual(activeFromManifest(session, manifest), manifest);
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