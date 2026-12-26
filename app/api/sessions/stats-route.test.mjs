import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST: sessionStatsRoute } = await jiti.import("./stats/route.ts");
const { MAX_SESSION_STATS_IDS } = await jiti.import("../../../lib/session-stats.ts");
const { getSessionSettings, invalidateSessionListCache, invalidateSessionPathCache } = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

const JSON_HEADERS = { host: "localhost", "Content-Type": "application/json" };
const START = Date.parse("2026-10-01T00:00:00.000Z");

function post(body, headers = JSON_HEADERS) {
  return sessionStatsRoute(new Request("http://localhost/api/sessions/stats", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

function at(seconds) {
  return new Date(START + seconds * 1000).toISOString();
}

function usage(input, output, cost) {
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } };
}

function exchange(id, parentId, startSecond, { input, output, cost }) {
  return [
    { type: "message", id: `${id}-u`, parentId, timestamp: at(startSecond), message: { role: "user", content: "go", timestamp: START + startSecond * 1000 } },
    {
      type: "message", id: `${id}-a`, parentId: `${id}-u`, timestamp: at(startSecond + 30),
      message: { role: "assistant", content: [{ type: "toolCall", id: `${id}-t`, name: "read", arguments: {} }], usage: usage(input, output, cost), timestamp: START + (startSecond + 30) * 1000 },
    },
  ];
}

async function writeSession(sessionsDir, id, lines) {
  const path = join(sessionsDir, `${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp: at(0), cwd: "/work/alpha" };
  await writeFile(path, `${[header, ...lines].map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}

async function scratchAgentDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-stats-route-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piSessions = new Map();
  invalidateSessionListCache();
  const ids = [];
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const id of ids) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  const sessionsDir = join(dir, "sessions", "--work-alpha--");
  await mkdir(sessionsDir, { recursive: true });
  return { sessionsDir, ids };
}

test("answers each session's tokens, cost, tool calls and active time, leaving out unknown ids", async (t) => {
  const { sessionsDir, ids } = await scratchAgentDir(t);
  ids.push("stats-main", "stats-child");
  await writeSession(sessionsDir, "stats-main", exchange("m", null, 0, { input: 1000, output: 200, cost: 0.02 }));
  const childPath = await writeSession(sessionsDir, "stats-child", exchange("c", null, 0, { input: 300, output: 50, cost: 0.004 }));

  const res = await post({ ids: ["stats-main", "stats-child", "stats-missing"] });
  assert.equal(res.status, 200);
  const { stats } = await res.json();
  assert.deepEqual(Object.keys(stats).sort(), ["stats-child", "stats-main"]);
  assert.deepEqual(stats["stats-main"].tokens, { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1200 });
  assert.equal(stats["stats-main"].cost, 0.02);
  assert.equal(stats["stats-main"].toolCalls, 1);
  assert.equal(stats["stats-main"].totalActiveMs, 30_000);
  assert.equal(stats["stats-child"].tokens.total, 350);

  // A later run's entries show up in the next poll.
  const more = exchange("c2", "c-a", 100, { input: 100, output: 10, cost: 0.001 });
  await appendFile(childPath, `${more.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const again = await (await post({ ids: ["stats-child"] })).json();
  assert.equal(again.stats["stats-child"].tokens.total, 460);
  assert.equal(again.stats["stats-child"].toolCalls, 2);
  assert.equal(again.stats["stats-child"].totalActiveMs, 60_000);
});

test("returns recorded model and thinking changes, including a run before its first response", async (t) => {
  const { sessionsDir, ids } = await scratchAgentDir(t);
  ids.push("stats-settings", "stats-legacy", "stats-empty");
  const path = await writeSession(sessionsDir, "stats-settings", [
    { type: "model_change", id: "model", parentId: null, timestamp: at(0), provider: "actual-provider", modelId: "call-override-model" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: at(1), thinkingLevel: "xhigh" },
  ]);
  const legacy = exchange("old", null, 0, { input: 10, output: 5, cost: 0 });
  Object.assign(legacy[1].message, { provider: "legacy-provider", model: "legacy-model" });
  await writeSession(sessionsDir, "stats-legacy", legacy);
  await writeSession(sessionsDir, "stats-empty", []);

  const { stats } = await (await post({ ids })).json();
  assert.deepEqual(stats["stats-settings"].model, { provider: "actual-provider", modelId: "call-override-model" });
  assert.equal(stats["stats-settings"].thinkingLevel, "xhigh");
  assert.equal(stats["stats-settings"].tokens.total, 0);
  assert.deepEqual(stats["stats-legacy"].model, { provider: "legacy-provider", modelId: "legacy-model" });
  assert.equal(stats["stats-legacy"].thinkingLevel, "off");
  assert.equal(stats["stats-empty"].model, null);
  assert.equal(stats["stats-empty"].thinkingLevel, "off");

  await appendFile(path, `${JSON.stringify({ type: "thinking_level_change", id: "off", parentId: "thinking", timestamp: at(2), thinkingLevel: "off" })}\n`);
  const again = await (await post({ ids: ["stats-settings"] })).json();
  assert.equal(again.stats["stats-settings"].thinkingLevel, "off");
  assert.deepEqual(again.stats["stats-settings"].model, stats["stats-settings"].model);
});

test("reads a live manager's selected branch and refreshes settings when only its leaf changes", async (t) => {
  const { sessionsDir, ids } = await scratchAgentDir(t);
  ids.push("stats-branches");
  const path = await writeSession(sessionsDir, "stats-branches", [
    { type: "model_change", id: "root", parentId: null, timestamp: at(0), provider: "provider", modelId: "root-model" },
    { type: "thinking_level_change", id: "root-level", parentId: "root", timestamp: at(1), thinkingLevel: "low" },
    { type: "model_change", id: "other", parentId: "root-level", timestamp: at(2), provider: "other-provider", modelId: "other-model" },
    { type: "thinking_level_change", id: "other-level", parentId: "other", timestamp: at(3), thinkingLevel: "high" },
  ]);
  const manager = SessionManager.open(path);
  // The route reads live stats through the runtime: a mirror for getRpcSession
  // and a session.view handler that summarises the fixture manager as the
  // runtime's would, so a leaf move (no new entry) is what the stats follow.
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
  client.sessions.set("stats-branches", {
    sessionId: "stats-branches", sessionFile: path, cwd: "/work/alpha", alive: true, running: false,
    awaitingInput: false, isStreaming: false, streamingMessage: undefined, leaf: null,
    seqAtSubscribe: null, buffer: [], bufferDropped: 0, listeners: new Set(), gapListeners: new Set(), streamCount: 0,
  });
  globalThis.__piRuntimeRequestHandler = async (method, params) => {
    if (method === "session.view" && params.sessionId === "stats-branches") {
      const entries = manager.getEntries();
      return {
        mode: "stats", sessionId: "stats-branches", sessionFile: path, cwd: "/work/alpha",
        leafId: manager.getLeafId(), entryCount: entries.length,
        latestEntryId: entries.at(-1)?.id ?? null,
        summary: {
          tokens: {}, cost: {}, toolCalls: {}, totalActiveMs: 0,
          ...getSessionSettings(entries, manager.getLeafId()),
        },
      };
    }
    throw new Error(`unexpected runtime method ${method}`);
  };
  t.after(() => {
    client.sessions.delete("stats-branches");
    if (previousClient === undefined) delete globalThis.__piWebRuntimeClient;
    else globalThis.__piWebRuntimeClient = previousClient;
    if (previousHandler === undefined) delete globalThis.__piRuntimeRequestHandler;
    else globalThis.__piRuntimeRequestHandler = previousHandler;
  });
  const read = async () => (await (await post({ ids: ["stats-branches"] })).json()).stats["stats-branches"];
  assert.deepEqual((await read()).model, { provider: "other-provider", modelId: "other-model" });
  assert.equal((await read()).thinkingLevel, "high");
  const count = manager.getEntries().length;
  manager.branch("root-level");
  assert.equal(manager.getEntries().length, count, "navigation appends no entry");
  assert.deepEqual((await read()).model, { provider: "provider", modelId: "root-model" });
  assert.equal((await read()).thinkingLevel, "low");
  manager.resetLeaf();
  assert.equal((await read()).model, null);
  assert.equal((await read()).thinkingLevel, "off");
  assert.equal(manager.getEntries().length, count, "stats reads never write or start an agent");
});

test("refuses malformed requests", async () => {
  assert.equal((await post({ ids: [] })).status, 400);
  assert.equal((await post({ ids: ["../etc"] })).status, 400);
  // The cap a caller must batch by is the exported constant, and the refusal names it (#1728).
  assert.equal(MAX_SESSION_STATS_IDS, 200);
  const overCap = await post({ ids: Array.from({ length: MAX_SESSION_STATS_IDS + 1 }, (_, i) => `s${i}`) });
  assert.equal(overCap.status, 400);
  assert.match((await overCap.json()).error, new RegExp(String(MAX_SESSION_STATS_IDS)));
  assert.equal((await post("{")).status, 400);
  assert.equal((await post({ ids: ["a"] }, { host: "localhost", "Content-Type": "text/plain" })).status, 415);
});
