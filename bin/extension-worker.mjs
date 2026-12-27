#!/usr/bin/env node
/**
 * Per-session extension worker: the ONLY process that imports sandboxed
 * plugin JavaScript for one logical session. Started by the trusted
 * child-launcher under the session's Seatbelt profile. The runtime talks to
 * it over a private unix socket with a per-launch token handed through fd 3.
 *
 * Responsibilities: load Sandboxed=ON plugins only (worker-view settings),
 * run session_start / tool_call / tool_result / session_shutdown handlers,
 * execute tool handlers. Everything else (commands, UI, provider
 * registration, MCP) is unsupported and reported, never proxied to the
 * runtime as a fallback.
 */
import { closeSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { DefaultPackageManager, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { createPartitionedSettingsManager } from "../lib/sandbox/partitioned-settings.mjs";
import { pluginIdentityForFile, pluginIdentityForPackage, scanAutoDiscoveredExtensions } from "../lib/plugin-sandbox.mjs";
import {
  ExtensionWorkerErrorCode, encodeWorkerFrame, isSafeWorkerSessionId, isValidGeneration,
  sanitizeForWire, validateWorkerEnvelope,
} from "../lib/sandbox/extension-worker-protocol.mjs";

const [socketPath, tempDir, defaultCwd] = process.argv.slice(2);
let bootstrap;
try { bootstrap = JSON.parse(readFileSync(3, "utf8")); } catch { bootstrap = null; }
try { closeSync(3); } catch {}
const token = typeof bootstrap?.token === "string" ? bootstrap.token : "";
const config = bootstrap?.config ?? {};
const sessionId = config.sessionId;
const generation = config.generation;
if (!socketPath || !token || !tempDir || !defaultCwd || !isSafeWorkerSessionId(sessionId) || !isValidGeneration(generation)
  || typeof config.cwd !== "string" || !config.cwd || typeof config.agentDir !== "string" || !config.agentDir
  || !Array.isArray(config.sandboxedIds) || config.sandboxedIds.length === 0) {
  process.stderr.write("pi-desk extension worker: invalid startup configuration\n");
  process.exit(64);
}
const cwd = resolve(config.cwd);
const agentDir = resolve(config.agentDir);
const sandboxedIds = new Set(config.sandboxedIds.filter((id) => typeof id === "string"));
const pluginStateDir = typeof config.pluginStateDir === "string" && config.pluginStateDir ? resolve(config.pluginStateDir) : join(tempDir, "plugins");
try { mkdirSync(pluginStateDir, { recursive: true, mode: 0o700 }); } catch {}

const state = { loadPromise: null, loaded: false, tools: new Map(), extensions: [], diagnostics: [], unsupported: [], aborts: new Map(), seenRequests: new Set(), authenticated: false };

function narrowUi() {
  return {
    notify() {}, setStatus() {}, setWidget() {}, setTitle() {},
    async select() { return undefined; }, async confirm() { return false; }, async input() { return undefined; },
    async custom() { return undefined; }, setEditorText() {}, pasteToEditor() {},
  };
}
function narrowCtx() {
  return {
    cwd, hasUI: false, mode: "print", ui: narrowUi(), sessionManager: null,
    get model() { return undefined; }, get isIdle() { return true; },
    get signal() { return undefined; },
    abort() {}, shutdown() {},
    async newSession() { return { cancelled: true }; }, async fork() { return { cancelled: true }; },
    async switchSession() { return { cancelled: true }; }, async reload() {},
  };
}
function identityForExtension(extension, packageRoots) {
  const path = extension.path;
  if (typeof path === "string" && path.startsWith("/")) {
    for (const base of [agentDir, join(cwd, ".pi")]) {
      const rel = relative(base, path);
      if (rel && !rel.startsWith("..") && /\.(?:ts|js|mts|mjs)$/i.test(rel)) {
        const identity = pluginIdentityForFile(base === agentDir ? "global" : "project", rel);
        if (identity && sandboxedIds.has(identity)) return identity;
      }
    }
    let best = null;
    for (const root of packageRoots) {
      if (path === root.root || path.startsWith(root.root + "/")) if (!best || root.root.length > best.root.length) best = root;
    }
    if (best) return pluginIdentityForPackage(best.source, best.scope);
  }
  return null;
}
async function runHandlers(event, payload) {
  const results = [];
  for (const extension of state.extensions) {
    const handlers = extension.handlers?.get(event) ?? [];
    for (const handler of handlers) {
      try { results.push(sanitizeForWire(await handler({ type: event, ...sanitizeForWire(payload ?? {}) }, narrowCtx()))); }
      catch (error) { state.diagnostics.push({ plugin: identityForExtension(extension, []), event, error: String(error?.message ?? error) }); results.push({ error: String(error?.message ?? error) }); }
    }
  }
  return results;
}

async function loadExtensions() {
  const autoDiscovered = scanAutoDiscoveredExtensions({ agentDir, cwd, projectTrusted: config.projectTrusted !== false });
  const settingsManager = createPartitionedSettingsManager({ cwd, agentDir, mode: "worker", sandboxedIds, autoDiscovered, projectTrusted: config.projectTrusted !== false });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [] });
  await loader.reload();
  const result = loader.getExtensions();
  state.extensions = result.extensions ?? [];
  for (const error of result.errors ?? []) state.diagnostics.push({ error: "extension load failed: " + error.path + ": " + (error.error?.message ?? error.error) });
  let packageRoots = [];
  try {
    packageRoots = new DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages()
      .filter((pkg) => pkg.installedPath)
      .map((pkg) => ({ source: pkg.source, scope: pkg.scope === "project" ? "project" : "global", root: resolve(pkg.installedPath) }));
  } catch {}
  const seenTools = new Set();
  for (const extension of state.extensions) {
    const identity = identityForExtension(extension, packageRoots);
    if (!identity) { state.diagnostics.push({ error: "loaded extension outside the sandboxed plan: " + extension.path }); continue; }
    for (const [name, entry] of extension.tools ?? []) {
      const definition = entry?.definition ?? entry;
      if (!definition || seenTools.has(name)) { state.diagnostics.push({ plugin: identity, error: "duplicate tool name refused: " + name }); continue; }
      seenTools.add(name);
      state.tools.set(name, { definition, identity, extensionPath: extension.path });
    }
    for (const event of ["context", "before_agent_start", "agent_end", "compaction_start", "compaction_end", "resources_discover", "input", "model_select", "session_tree", "project_trust"]) {
      if ((extension.handlers?.get(event) ?? []).length > 0) state.unsupported.push({ plugin: identity, capability: "hook:" + event });
    }
    if ((extension.commands?.size ?? 0) > 0) state.unsupported.push({ plugin: identity, capability: "commands" });
    if ((extension.shortcuts?.size ?? 0) > 0) state.unsupported.push({ plugin: identity, capability: "shortcuts" });
    try {
      if (typeof extension.path === "string" && existsSync(extension.path) && statSync(extension.path).isFile()
        && /\.registerProvider\s*\(/.test(readFileSync(extension.path, "utf8").slice(0, 1_000_000))) {
        state.unsupported.push({ plugin: identity, capability: "model-provider" });
        state.diagnostics.push({ plugin: identity, error: "model provider registration is unsupported in the extension worker; provider models from this plugin are unavailable" });
      }
    } catch {}
  }
  await runHandlers("session_start", { reason: "startup", previousSessionFile: null });
  state.loaded = true;
}

async function executeTool(payload, send) {
  const { toolCallId, name, args } = payload ?? {};
  const record = state.tools.get(name);
  if (!record) { const error = new Error("unknown sandboxed tool: " + name); error.code = ExtensionWorkerErrorCode.UNKNOWN_TOOL; throw error; }
  const callResults = await runHandlers("tool_call", { toolCallId, toolName: name, input: args ?? {} });
  if (callResults.some((r) => r && typeof r === "object" && r.block === true)) {
    return { content: [{ type: "text", text: "Blocked by a sandboxed plugin hook." }], details: {}, isError: true, blocked: true };
  }
  const controller = new AbortController();
  state.aborts.set(toolCallId, controller);
  try {
    const result = await record.definition.execute(toolCallId, args ?? {}, controller.signal, (update) => {
      send({ v: 1, type: "event", event: "tool-update", sessionId, generation, toolCallId, update: sanitizeForWire(update) });
    }, narrowCtx());
    const sanitized = sanitizeForWire(result);
    await runHandlers("tool_result", { toolCallId, toolName: name, input: args ?? {}, result: sanitized, isError: false });
    return sanitized;
  } finally { state.aborts.delete(toolCallId); }
}

function handleConnection(socket) {
  let buffer = ""; let ready = false;
  const send = (message) => { try { socket.write(encodeWorkerFrame(message)); } catch {} };
  const fail = (code, message) => send({ v: 1, type: "response", id: null, ok: false, error: { code, message } });
  socket.on("data", async (chunk) => {
    buffer += chunk.toString("utf8");
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      if (Buffer.byteLength(line, "utf8") > 8 * 1024 * 1024) { fail(ExtensionWorkerErrorCode.FRAME_TOO_LARGE, "frame too large"); socket.end(); return; }
      let message;
      try { message = JSON.parse(line); } catch { fail(ExtensionWorkerErrorCode.INVALID_PAYLOAD, "invalid JSON frame"); continue; }
      const problem = validateWorkerEnvelope(message);
      if (problem) { fail(ExtensionWorkerErrorCode.INVALID_PAYLOAD, problem); continue; }
      if (!ready) {
        if (message.type !== "auth") { fail(ExtensionWorkerErrorCode.UNAUTHENTICATED, "authentication required"); socket.end(); return; }
        const okToken = (() => { try { const a = Buffer.from(message.token); const b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b); } catch { return false; } })();
        if (!okToken || message.sessionId !== sessionId || message.generation !== generation) { fail(ExtensionWorkerErrorCode.UNAUTHENTICATED, "authentication failed"); socket.end(); return; }
        ready = true;
        await state.loadPromise;
        send({ v: 1, type: "ready", sessionId, generation, pid: process.pid, loaded: state.loaded,
          tools: [...state.tools.values()].map(({ definition, identity }) => ({ name: definition.name, label: definition.label, description: definition.description, promptSnippet: definition.promptSnippet, parameters: sanitizeForWire(definition.parameters), pluginIdentity: identity })),
          plugins: [...new Set([...state.tools.values()].map((t) => t.identity))], unsupported: state.unsupported, diagnostics: state.diagnostics });
        continue;
      }
      if (message.type === "cancel") { state.aborts.get(message.requestId)?.abort(); continue; }
      if (message.type !== "request") continue;
      if (message.sessionId !== sessionId) { send({ v: 1, type: "response", id: message.id, ok: false, error: { code: ExtensionWorkerErrorCode.SESSION_MISMATCH, message: "session mismatch" } }); continue; }
      if (message.generation !== generation) { send({ v: 1, type: "response", id: message.id, ok: false, error: { code: ExtensionWorkerErrorCode.STALE_GENERATION, message: "stale generation" } }); continue; }
      if (state.seenRequests.has(message.id)) { send({ v: 1, type: "response", id: message.id, ok: false, error: { code: ExtensionWorkerErrorCode.DUPLICATE_REQUEST, message: "duplicate request id" } }); continue; }
      state.seenRequests.add(message.id);
      if (state.seenRequests.size > 1000) state.seenRequests.delete(state.seenRequests.values().next().value);
      try {
        let result;
        if (message.op === "ping") result = { pong: true, loaded: state.loaded, pid: process.pid };
        else if (message.op === "tool") result = await executeTool(message.payload, send);
        else if (message.op === "hook") result = await runHandlers(message.payload?.event, message.payload?.payload);
        else if (message.op === "shutdown") { await runHandlers("session_shutdown", { reason: "shutdown" }); result = { shutdown: true }; send({ v: 1, type: "response", id: message.id, ok: true, result }); setTimeout(() => { killProcessGroup(); process.exit(0); }, 25); return; }
        else { send({ v: 1, type: "response", id: message.id, ok: false, error: { code: ExtensionWorkerErrorCode.UNSUPPORTED, message: "unsupported operation: " + message.op } }); continue; }
        send({ v: 1, type: "response", id: message.id, ok: true, result: sanitizeForWire(result) });
      } catch (error) {
        send({ v: 1, type: "response", id: message.id, ok: false, error: { code: error?.code ?? ExtensionWorkerErrorCode.TOOL_ERROR, message: String(error?.message ?? error) } });
      }
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => { for (const controller of state.aborts.values()) controller.abort(); });
}

try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch {}
const server = createServer(handleConnection);
server.on("error", (error) => { process.stderr.write("pi-desk extension worker socket error: " + String(error?.message ?? error) + "\n"); process.exit(70); });
server.listen(socketPath, () => {
  try { chmodSync(socketPath, 0o600); } catch {}
  process.stdout.write("pi-desk extension worker ready\n");
  state.loadPromise = loadExtensions().catch((error) => { process.stderr.write("pi-desk extension worker load failed: " + String(error?.message ?? error) + "\n"); process.exit(71); });
});
// The launcher spawns the worker detached (its own process group), so every
// descendant plugin spawned inherits that group. Kill the group on shutdown
// so a plugin's children never outlive the worker that started them.
function killProcessGroup() {
  try { process.kill(-process.pid, "SIGTERM"); } catch {}
  setTimeout(() => { try { process.kill(-process.pid, "SIGKILL"); } catch {} }, 500).unref();
}
process.on("SIGTERM", () => { killProcessGroup(); process.exit(0); });
process.on("SIGINT", () => { killProcessGroup(); process.exit(0); });
