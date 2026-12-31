import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { DELETE: deleteSession, GET: getSessionDetail, PATCH: renameSession } = await jiti.import("./[id]/route.ts");
const { GET: getSessionList } = await jiti.import("./route.ts");
const { GET: getRunningSessions } = await jiti.import("../agent/running/route.ts");
const { GET: getSessionState } = await jiti.import("./[id]/state/route.ts");
const {
  cacheSessionPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
} = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const {
  readSessionUiState,
  resetSessionUiStateCacheForTests,
  updateSessionUiState,
} = await jiti.import("../../../lib/session-ui-state.ts");
const { setRuntimeRequestHandlerForTests } = await jiti.import("../../../lib/runtime-client.ts");

test("list versions expose idle session creation, rename and deletion to other windows", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-sync-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => {
    const response = await getSessionList(new Request("http://localhost/api/sessions"));
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await list();
  assert.deepEqual(initial.sessions, []);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Cross-window search fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Already finished" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  const created = await list();
  assert.ok(created.sessionListVersion > initial.sessionListVersion);
  assert.equal(created.sessions[0].id, sessionId);
  assert.deepEqual(created.runningSessionIds, []);

  const context = { params: Promise.resolve({ id: sessionId }) };
  const url = `http://localhost/api/sessions/${sessionId}`;
  const renamed = await renameSession(new Request(url, { method: "PATCH", body: JSON.stringify({ name: "Renamed elsewhere" }) }), context);
  assert.equal(renamed.status, 200);
  const poll = await (await getRunningSessions()).json();
  assert.deepEqual(poll.runningSessionIds, []);
  assert.deepEqual(poll.awaitingInputSessionIds, [], "the sidebar's awaiting-input badge reads the same poll");
  assert.ok(poll.sessionListVersion > created.sessionListVersion);
  const updated = await list();
  assert.equal(updated.sessionListVersion, poll.sessionListVersion);
  assert.equal(updated.sessions[0].name, "Renamed elsewhere");
  assert.equal((await list()).sessionListVersion, poll.sessionListVersion, "reads must not create a refresh loop");

  assert.equal((await deleteSession(new Request(url, { method: "DELETE" }), context)).status, 200);
  const deleted = await list();
  assert.ok(deleted.sessionListVersion > updated.sessionListVersion);
  assert.deepEqual(deleted.sessions, []);
  assert.equal((await (await getRunningSessions()).json()).sessionListVersion, deleted.sessionListVersion);
});

test("the running poll carries the sidebar state revision and deleting a session forgets its pins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-ui-state-delete-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  resetSessionUiStateCacheForTests();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    resetSessionUiStateCacheForTests();
    await rm(dir, { recursive: true, force: true });
  });
  const revision = async () => (await (await getRunningSessions()).json()).sessionUiStateRevision;
  assert.equal(await revision(), 0);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Pinned then deleted", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  await updateSessionUiState({ action: "set", ids: [sessionId, "other-session"], pinned: true });
  assert.equal(await revision(), 1);

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${sessionId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, folderTrashed: false });
  assert.deepEqual(Object.keys(readSessionUiState().sessions), ["other-session"]);
  assert.equal(await revision(), 2);
});

test("session listing sends plain JSON and varies on Accept-Encoding for the server to compress", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-gzip-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // The list carries at most 500 characters of each first message, so a few
  // sessions make the body large enough to compress.
  const firstMessage = "compressible session content ".repeat(500);
  for (let index = 0; index < 4; index++) {
    const manager = SessionManager.create(dir);
    manager.appendMessage({ role: "user", content: firstMessage, timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  }
  invalidateSessionListCache();

  const response = await getSessionList(new Request("http://localhost/api/sessions", {
    headers: { "Accept-Encoding": "gzip" },
  }));

  assert.equal(response.status, 200);
  // Next 16.4.6 compresses route-handler responses. A handler-set
  // `Content-Encoding` is dropped as forwarded framing and the already-gzipped
  // bytes get encoded a second time, so the handler must send plain JSON.
  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.match(response.headers.get("Vary") ?? "", /(?:^|,\s*)Accept-Encoding(?:\s*,|$)/i);
  const payload = JSON.parse(await response.text());
  assert.equal(payload.sessions.length, 4);
  // Bounded by the fork's sessionListFirstMessage (its own test pins the limit).
  assert.ok(payload.sessions[0].firstMessage.length < firstMessage.length);
});

test("session listing sends a bounded first-message title, not the whole first prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-title-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // A pasted document: measured on a real ~/.pi, first messages were 84% of the list payload.
  const pasted = SessionManager.create(dir);
  pasted.appendMessage({ role: "user", content: `😀${"long pasted prompt ".repeat(1000)}`, timestamp: Date.now() });
  pasted.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  // An SDK skill expansion: the args the user typed come after the whole SKILL.md body.
  const skill = SessionManager.create(dir);
  const body = "Skill instructions. ".repeat(500);
  skill.appendMessage({
    role: "user",
    content: `<skill name="eli5" location="/s/eli5/SKILL.md">\nReferences are relative to /s/eli5.\n\n${body}\n</skill>\n\nquantum tunnelling`,
    timestamp: Date.now(),
  });
  skill.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  invalidateSessionListCache();

  for (const url of ["http://localhost/api/sessions", "http://localhost/api/sessions?summary=1"]) {
    const { sessions } = await (await getSessionList(new Request(url))).json();
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const pastedTitle = byId.get(pasted.getSessionId()).firstMessage;
    assert.equal(Array.from(pastedTitle).length, 201, url);
    assert.ok(pastedTitle.startsWith("😀long pasted prompt"), url);
    assert.ok(pastedTitle.endsWith("…"), url);
    assert.ok(!/[\uD800-\uDBFF]…$/.test(pastedTitle), "never ends on half a surrogate pair");
    assert.equal(byId.get(skill.getSessionId()).firstMessage, "/skill:eli5 quantum tunnelling", url);
  }
});

test("deleting an unpersisted session shuts down its runtime and invalidates caches", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-empty-"));
  const previousRegistry = globalThis.__piSessions;
  const ids = [];
  globalThis.__piSessions = new Map();
  // The route stops live sessions through the runtime client; answer its
  // shutdown call from the registry the test seeds, as the runtime would.
  setRuntimeRequestHandlerForTests(async (method, params) => {
    if (method === "session.shutdown") {
      const wrapper = globalThis.__piSessions.get(params.sessionId);
      if (wrapper) await wrapper.shutdown();
      return { closed: Boolean(wrapper) };
    }
    throw new Error(`unexpected runtime call ${method}`);
  });
  t.after(() => setRuntimeRequestHandlerForTests(null));
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    for (const id of ids) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  for (const persistOnShutdown of [false, true]) {
    const manager = SessionManager.create(dir, dir);
    const id = manager.getSessionId();
    const filePath = manager.getSessionFile();
    ids.push(id);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
    cacheSessionPath(id, filePath);
    let shutdownCalled = false;
    globalThis.__piSessions.set(id, {
      isRunning: () => false,
      isAwaitingInput: () => false,
      shutdown: async () => {
        shutdownCalled = true;
        if (persistOnShutdown) await writeFile(filePath, JSON.stringify(manager.getHeader()));
        globalThis.__piSessions.delete(id);
      },
    });
    const before = (await (await getRunningSessions()).json()).sessionListVersion;
    const response = await deleteSession(
      new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, folderTrashed: false });
    assert.equal(shutdownCalled, true);
    assert.equal(globalThis.__piSessions.has(id), false);
    assert.equal(globalThis.__piSessionPathCache.has(id), false);
    assert.equal([...globalThis.__piPathToSessionIdCache.values()].includes(id), false);
    assert.ok((await (await getRunningSessions()).json()).sessionListVersion > before);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
  }
});

test("deleting a session removes all persisted subagent descendants", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-reparent-"));
  // The route reaches the runtime client for live-session shutdown; answer it in
  // process (the pattern of the test above) and isolate the agent dir, so this
  // disk-level cascade never discovers the developer's live checkout runtime —
  // an open event-stream socket to it keeps the test worker alive forever.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  setRuntimeRequestHandlerForTests(async (method) => {
    if (method === "session.shutdown") return { closed: false };
    throw new Error(`unexpected runtime call ${method}`);
  });
  t.after(() => setRuntimeRequestHandlerForTests(null));
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const grandparentPath = join(dir, "grandparent.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childPath = join(dir, "child.jsonl");
  const grandchildPath = join(dir, "grandchild.jsonl");
  const parentId = "delete-reparent-parent";
  const childId = "delete-reparent-child";
  const grandchildId = "delete-reparent-grandchild";
  const header = (id, parentSession) => JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    ...(parentSession ? { parentSession } : {}),
  });
  await writeFile(grandparentPath, `${header("delete-reparent-grandparent")}\n`);
  await writeFile(parentPath, `${header(parentId, grandparentPath)}\n`);
  await writeFile(childPath, [
    header(childId, parentPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: parentId,
        parentSessionPath: parentPath,
        profile: "Explore",
        description: "Inspect parser",
      },
    }),
    "",
  ].join("\n"));
  await writeFile(grandchildPath, [
    header(grandchildId, childPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "grandchild-meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: childId,
        parentSessionPath: childPath,
        profile: "Review",
        description: "Review parser",
      },
    }),
    "",
  ].join("\n"));
  cacheSessionPath(parentId, parentPath);
  t.after(async () => {
    invalidateSessionPathCache(parentId);
    await rm(dir, { recursive: true, force: true });
  });

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );

  assert.equal(response.status, 200);
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  await assert.rejects(readFile(childPath), { code: "ENOENT" });
  await assert.rejects(readFile(grandchildPath), { code: "ENOENT" });
});

test("live detail and state routes work without a persisted JSONL file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-live-route-"));
  // Integration tests exercise route and session behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let runtime;
  t.after(async () => {
    // Stop the host before removing the state directory, independent of after-hook ordering.
    await runtime?.stop();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await import("node:fs/promises").then((m) => m.mkdir(cwd, { recursive: true }));
  await writeFile(join(dir, "settings.json"), "{}");

  const { withRuntimeHost } = await import("../../../runtime/host-harness.mjs");
  runtime = await withRuntimeHost(t, { agentDir: dir });
  const { startRpcSession } = await jiti.import("../../../lib/runtime-client.ts");
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const started = await startRpcSession("__new__live-route", "", cwd, {});
  const id = started.realSessionId;
  const wrapper = getRpcSession(id);
  assert.ok(wrapper, "the host started a wrapper for the session");
  // The runtime host harness owns wrapper teardown and shuts every session down.
  // One user message in the manager, nothing persisted yet: the routes must
  // serve the live wrapper, not the (missing) file.
  wrapper.inner.sessionManager.appendMessage({ role: "user", content: "hello live", timestamp: Date.now() });
  // The SDK flushes the file on start; remove it so the read has no file to
  // fall back to and must serve the live wrapper.
  await rm(wrapper.inner.sessionManager.getSessionFile(), { force: true });
  const routeContext = { params: Promise.resolve({ id }) };
  const detailResponse = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`),
    routeContext,
  );
  const stateResponse = await getSessionState(
    new Request(`http://localhost/api/sessions/${id}/state`),
    routeContext,
  );
  const detail = await detailResponse.json();

  assert.equal(detailResponse.status, 200);
  assert.equal(detail.info.transient, true);
  assert.deepEqual(detail.context.messages.map((message) => message.content), ["hello live"]);
  assert.equal(stateResponse.status, 200);
  const stateBody = await stateResponse.json();
  assert.equal(stateBody.running, true);
  assert.equal(stateBody.state.isStreaming, false);
  assert.equal(typeof stateBody.state.systemPrompt, "string");
});

test("session detail sends plain JSON for the server to compress", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-live-route-gzip-"));
  // Integration tests exercise route and session behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let runtime;
  t.after(async () => {
    // Stop the host before removing the state directory, independent of after-hook ordering.
    await runtime?.stop();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await import("node:fs/promises").then((m) => m.mkdir(cwd, { recursive: true }));
  await writeFile(join(dir, "settings.json"), "{}");

  const { withRuntimeHost } = await import("../../../runtime/host-harness.mjs");
  runtime = await withRuntimeHost(t, { agentDir: dir });
  const { startRpcSession } = await jiti.import("../../../lib/runtime-client.ts");
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const started = await startRpcSession("__new__live-route-gzip", "", cwd, {});
  const id = started.realSessionId;
  const wrapper = getRpcSession(id);
  assert.ok(wrapper, "the host started a wrapper for the session");
  // The runtime host harness owns wrapper teardown and shuts every session down.
  const firstMessage = "large session detail content ".repeat(500);
  wrapper.inner.sessionManager.appendMessage({ role: "user", content: firstMessage, timestamp: Date.now() });
  await rm(wrapper.inner.sessionManager.getSessionFile(), { force: true });

  const response = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`, {
      headers: { "Accept-Encoding": "gzip" },
    }),
    { params: Promise.resolve({ id }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Encoding"), null);
  const payload = JSON.parse(await response.text());
  assert.equal(payload.info.firstMessage, firstMessage);
});
