// PATCH /api/sessions/[id] renames through the live session's own manager
// whenever one is alive, so the detail GET (which reads that manager) and later
// appends see the new name. Only a session with no live wrapper is renamed on disk.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-rename-")));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.PI_AGENT_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
const sessionsDir = join(home, ".pi", "agent", "sessions", "--rename-fixture--");
mkdirSync(sessionsDir, { recursive: true });

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET, PATCH } = await jiti.import("./[id]/route.ts");

function flushedSession(name) {
  const manager = SessionManager.create(home, sessionsDir);
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: 2 });
  manager.appendSessionInfo(name);
  return manager;
}

function register(manager) {
  // The route reads the live session through the runtime now: a mirror for
  // getRpcSession, and a handler for session.rename / session.view that acts
  // on the fixture manager the way the runtime's manager would.
  const id = manager.getSessionId();
  const previousClient = globalThis.__piWebRuntimeClient;
  const previousHandler = globalThis.__piRuntimeRequestHandler;
  const client = previousClient && !previousClient.closed ? previousClient : {
    closed: false,
    status: { state: "idle", runtimeId: null, pid: null, protocol: null, transport: null, startedAt: null, seq: 0, reconnects: 0, lastError: null, lastStateChangedAt: Date.now(), connectedAt: null, runtime: null },
    sessions: new Map(), running: new Set(), awaitingInput: new Set(), completionSuppressed: new Set(),
    subagentsActive: [], sessionInfos: [], sessionInfosAt: 0, bgRunning: { sessions: {} },
    runningListeners: new Set(), statusListeners: new Set(), bgRunningListeners: new Set(),
    transport: null, endpoint: null, connecting: null, streamRelease: null, reconnectTimer: null,
    reconnects: 0, reconnectDelay: 1000, liveSessionEpoch: 0, liveSessionIds: new Set(), liveSessionListeners: new Set(),
  };
  globalThis.__piWebRuntimeClient = client;
  client.sessions.set(id, {
    sessionId: id, sessionFile: manager.getSessionFile(), cwd: home, alive: true, running: false,
    awaitingInput: false, isStreaming: false, streamingMessage: undefined, leaf: null,
    seqAtSubscribe: null, buffer: [], bufferDropped: 0, listeners: new Set(), gapListeners: new Set(), streamCount: 0,
  });
  globalThis.__piRuntimeRequestHandler = async (method, params) => {
    if (method === "session.rename" && params.sessionId === id) {
      manager.appendSessionInfo(String(params.name));
      return true;
    }
    if (method === "session.view" && params.sessionId === id) {
      const entries = manager.getEntries();
      return {
        mode: "detail", sessionId: id, sessionFile: manager.getSessionFile(), cwd: home,
        leafId: manager.getLeafId(), entryCount: entries.length,
        latestEntryId: entries.at(-1)?.id ?? null,
        context: { messages: [] }, tree: [], treeEntries: [], stats: {}, totalActiveMs: 0,
        sessionName: manager.getSessionName() ?? null, firstUserMessage: "hi",
        header: { id, cwd: home, timestamp: new Date(0).toISOString() }, subagent: null,
      };
    }
    throw new Error(`unexpected runtime method ${method}`);
  };
  after(() => {
    client.sessions.delete(id);
    if (previousClient === undefined) delete globalThis.__piWebRuntimeClient;
    else globalThis.__piWebRuntimeClient = previousClient;
    if (previousHandler === undefined) delete globalThis.__piRuntimeRequestHandler;
    else globalThis.__piRuntimeRequestHandler = previousHandler;
  });
  return id;
}

const rename = (id, name) => PATCH(
  new Request(`http://localhost/api/sessions/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  { params: Promise.resolve({ id }) },
);
const detailName = async (id) => {
  const response = await GET(new Request(`http://localhost/api/sessions/${id}`), { params: Promise.resolve({ id }) });
  return (await response.json()).info?.name;
};

test("renaming a live, flushed session updates the live manager, the detail and the file", async () => {
  const manager = flushedSession("Old title");
  const id = register(manager);

  const response = await rename(id, "  New title ");
  assert.equal(response.status, 200);
  assert.equal(manager.getSessionName(), "New title");
  assert.equal(await detailName(id), "New title");
  assert.equal(SessionManager.open(manager.getSessionFile()).getSessionName(), "New title");

  // The name sits on the live branch, so the next entry follows it instead of forking around it.
  const nameEntry = manager.getLeafEntry();
  assert.equal(nameEntry.type, "session_info");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "again" }], timestamp: 3 });
  assert.equal(manager.getLeafEntry().parentId, nameEntry.id);
});

test("an empty name clears a live session's title", async () => {
  const manager = flushedSession("Old title");
  const id = register(manager);
  assert.equal((await rename(id, "")).status, 200);
  assert.equal(manager.getSessionName(), undefined);
});

test("without a live wrapper the name is written to the file", async () => {
  const manager = flushedSession("Old title");
  const id = manager.getSessionId();
  assert.equal((await rename(id, "On disk")).status, 200);
  assert.equal(SessionManager.open(manager.getSessionFile()).getSessionName(), "On disk");
});
