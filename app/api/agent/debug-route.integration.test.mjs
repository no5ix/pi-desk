import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// These integration cases intentionally exercise an unavailable runtime. Never let
// the test process discover the developer's live checkout runtime and attach its event stream.
const previousRuntimeCwd = process.env.PI_RUNTIME_CWD;
process.env.PI_RUNTIME_CWD = join(tmpdir(), `pi-web-debug-no-runtime-${process.pid}`);
after(() => {
  if (previousRuntimeCwd === undefined) delete process.env.PI_RUNTIME_CWD;
  else process.env.PI_RUNTIME_CWD = previousRuntimeCwd;
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

// The debug panel polls this every two seconds while it is open: reading must leave the
// session exactly as it was, and an id the server holds nothing for must stay that way.
test("the debug route only reads: no wrapper started, no liveness registered, the idle timer untouched", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-agent-debug-"));
  // Integration tests exercise route and session behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  t.after(async () => {
    await session?.shutdown();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(dir, "settings.json"), "{}");

  const { getRpcSession, startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const {
    hasActiveSessionLivenessProvider,
    listRegisteredSessionLivenessProviders,
  } = await jiti.import("../../../lib/session-liveness.ts");
  const { GET } = await jiti.import("./debug/route.ts");
  const started = await startRpcSession("__new__agent-debug", "", cwd, {});
  session = started.session;
  const id = started.realSessionId;
  await session.waitUntilReady();

  const read = async (query) => {
    const response = await GET(new Request(`http://localhost/api/agent/debug${query}`));
    return { status: response.status, cacheControl: response.headers.get("Cache-Control"), text: await response.text() };
  };

  // An id the server holds nothing for.
  const unknown = "00000000-0000-4000-8000-000000000000";
  const providersBefore = listRegisteredSessionLivenessProviders();
  const missing = await read(`?session=${unknown}`);
  assert.equal(missing.status, 200);
  assert.equal(missing.cacheControl, "no-store");
  const missingBody = JSON.parse(missing.text);
  assert.equal(missingBody.session.sessionId, unknown);
  assert.equal(missingBody.session.wrapper, null);
  assert.equal(missingBody.session.starting, false);
  assert.equal(getRpcSession(unknown), undefined, "a debug read never starts a wrapper");
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: unknown }), false, "nor registers liveness");
  assert.deepEqual(listRegisteredSessionLivenessProviders(), providersBefore);

  // A live wrapper: its idle timer object, deadline and last command stay as they were.
  const sendCalls = [];
  const send = session.send.bind(session);
  session.send = (command) => {
    sendCalls.push(command.type);
    return send(command);
  };
  const before = session.getDebugSnapshot();
  const timerBefore = session.idleTimer;
  assert.equal(typeof before.idle.nextCheckAt, "number");

  const live = await read(`?session=${encodeURIComponent(id)}`);
  assert.equal(live.status, 200);
  assert.equal(live.cacheControl, "no-store");
  const body = JSON.parse(live.text);
  // The session registry is the **runtime's** (the Pi SDK runs in its own process and Next.js is a
  // client of it): a web-process read never consults an in-process wrapper, and with no runtime
  // answering it reports the runtime unavailable and the session view empty. What the read must not
  // do — start a wrapper, register liveness, move an idle timer — is asserted below against the
  // wrapper this test started in-process.
  assert.equal(body.session.sessionId, id);
  assert.equal(body.session.wrapper, null, "no runtime is answering, so the runtime's registry is empty");
  assert.equal(body.server.runtime.state, "unavailable", "the snapshot names the outage, it does not fake the view");
  assert.deepEqual(body.sessions, [], "the session list is the runtime's, never this process's map");
  assert.deepEqual(body.server.wrappers, { alive: 0, closing: 0, starting: 0 },
    "the wrapper counts follow the same delegation: an empty runtime view, not the in-process map");

  assert.deepEqual(sendCalls, [], "the route never sends a command");
  assert.ok(session.idleTimer === timerBefore, "the idle timer was neither cleared nor re-armed");
  assert.deepEqual(session.getDebugSnapshot().idle, before.idle);
  assert.deepEqual(session.getDebugSnapshot().lastCommand, before.lastCommand);
  assert.equal(session.getDebugSnapshot().eventListeners, before.eventListeners, "no stream was opened");
  assert.deepEqual(listRegisteredSessionLivenessProviders(), providersBefore);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: id }), false);

  // Counts, states and times only: neither the system prompt nor a path.
  const systemPrompt = session.inner.systemPrompt;
  assert.ok(systemPrompt.length > 20, "the session has a prompt to leak");
  assert.ok(!live.text.includes(systemPrompt));
  assert.ok(!live.text.includes(systemPrompt.slice(0, 40)));
  assert.ok(!live.text.includes(dir), "no path of the session's");

  // Without ?session=, or with one no session id is that long: the global layer only.
  assert.equal(JSON.parse((await read("")).text).session, null);
  assert.equal(JSON.parse((await read(`?session=${"x".repeat(513)}`)).text).session, null);
  assert.equal(JSON.parse((await read("?session=")).text).session, null);

  // The events route labels a stream with the page's id (an invalid one with none) and keeps
  // nothing alive for it: the page's lease renewals do that.
  //
  // The stream serves a session of the **runtime's** registry: with no runtime answering, the
  // route's start path is the runtime's own sentence (`startup_error`), and this block is the
  // live-runtime case — like the external-append section of e2e/run.mjs, it needs a real runtime.
  // The read-only contract asserted above holds in every shape; this one runs where the runtime runs.
  if (body.server.runtime.state !== "unavailable") {
  const { GET: openEvents } = await jiti.import("./[id]/events/route.ts");
  const openStream = async (holder) => {
    const abortController = new AbortController();
    t.after(() => abortController.abort());
    const response = await openEvents(
      new Request(`http://localhost/api/agent/${encodeURIComponent(id)}/events?holder=${encodeURIComponent(holder)}`, {
        signal: abortController.signal,
      }),
      { params: Promise.resolve({ id }) },
    );
    const reader = response.body.getReader();
    await reader.read();
    assert.match(new TextDecoder().decode((await reader.read()).value), /"type":"connected"/);
    return abortController;
  };
  const labelled = await openStream("page-debug");
  const unlabelled = await openStream("not a holder!");
  const withStreams = JSON.parse((await read(`?session=${encodeURIComponent(id)}`)).text);
  assert.deepEqual(
    withStreams.session.eventStreams.map((stream) => stream.holder ?? "(none)").sort(),
    ["(none)", "page-debug"],
  );
  assert.ok(withStreams.session.eventStreams.every((stream) => typeof stream.connectedAt === "number"));
  assert.ok(withStreams.server.pages.some((row) => row.holder === "page-debug" && row.agent === 1));
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: id }), false, "a stream registers no liveness");
  assert.deepEqual(listRegisteredSessionLivenessProviders(), providersBefore);
  labelled.abort();
  unlabelled.abort();
  assert.deepEqual(JSON.parse((await read(`?session=${encodeURIComponent(id)}`)).text).session.eventStreams, []);
  } else {
    t.diagnostic("the stream-labeling checks need a running Pi SDK runtime (the events route serves the runtime's registry); this process has none, and the read-only contract above is the in-process contract");
  }
});

// The metered view (`?memory=1`): the answer to "the server is using 10 GB" has
// to name a store, and the panel's two-second poll must not pay for the walk.
test("the debug route meters the process only when asked, and names the loaded transcripts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-agent-memory-"));
  // Integration tests exercise route and session behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  t.after(async () => {
    await session?.shutdown();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(dir, "settings.json"), "{}");

  const { startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const { GET } = await jiti.import("./debug/route.ts");
  const started = await startRpcSession("__new__agent-memory", "", cwd, {});
  session = started.session;
  await session.waitUntilReady();

  const plain = JSON.parse(await (await GET(new Request("http://localhost/api/agent/debug"))).text());
  assert.equal(plain.server.memory, undefined, "the default snapshot stays the cheap one");

  const metered = JSON.parse(await (await GET(new Request("http://localhost/api/agent/debug?memory=1"))).text());
  const memory = metered.server.memory;
  assert.ok(memory, "?memory=1 answers with the metered view");
  assert.ok(memory.rss > 0 && memory.heapLimit > 0);
  // The live transcripts belong to the runtime, and the bucket label says so: a web process that
  // is not the runtime's meter must not count its own in-process map as the runtime's sessions.
  const live = memory.buckets.find((bucket) => bucket.name === "sessions.live (runtime)");
  assert.ok(live, "the bucket names its owner in the label");
  assert.equal(live.count, 0, "no runtime is answering this web process, so its registry reads empty");
  assert.ok(live.bytes >= 0);
  const text = JSON.stringify(memory);
  assert.ok(!text.includes(dir), "a meter read leaks no path of the session's");
});

// A page renews its lease every 30 seconds; its memory numbers ride on that
// request. The renewal is the contract, so a body it cannot read changes nothing.
test("a lease renewal carries the page's memory numbers without changing what a renewal does", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-agent-lease-"));
  // Integration tests exercise route and session behavior, not the trusted macOS
  // child-launcher lifecycle. Explicitly disable the per-session OS sandbox in this
  // isolated agent directory so these tests remain portable and reach their assertions.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({
    mode: "off",
    writableRoots: [],
    denyRead: [],
  }) + "\n");

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  t.after(async () => {
    await session?.shutdown();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(dir, "settings.json"), "{}");

  const { startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const { POST } = await jiti.import("./[id]/lease/route.ts");
  const { listPageMemory } = await jiti.import("../../../lib/server-memory.ts");
  const started = await startRpcSession("__new__agent-lease", "", cwd, {});
  session = started.session;
  const id = started.realSessionId;
  await session.waitUntilReady();

  const lease = async (body, raw) => POST(
    raw === undefined
      ? new Request(`http://localhost/api/agent/${id}/lease`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      : new Request(`http://localhost/api/agent/${id}/lease`, { method: "POST", body: raw }),
    { params: Promise.resolve({ id }) },
  );

  const deadlineBefore = session.getDebugSnapshot().idle.nextCheckAt;
  const response = await lease({ memory: { jsHeapBytes: 123456, domNodes: 900, messages: 12, renderedRows: 5, queuedPrompts: 2 } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(typeof result.running, "boolean");
  const page = listPageMemory().find((row) => row.sessionId === id);
  assert.ok(page, "the page's numbers were recorded");
  assert.equal(page.jsHeapBytes, 123456);
  assert.equal(page.messages, 12);
  assert.ok(session.getDebugSnapshot().idle.nextCheckAt >= deadlineBefore, "and the renewal renewed the countdown");

  // Fields are coerced, never trusted: a string count is 0, a negative heap is null.
  await lease({ memory: { jsHeapBytes: -5, domNodes: "900", messages: Number.MAX_SAFE_INTEGER } });
  const sanitized = listPageMemory().find((row) => row.sessionId === id);
  assert.equal(sanitized.jsHeapBytes, null);
  assert.equal(sanitized.domNodes, 0);
  assert.equal(sanitized.messages, 0);

  // No body at all (an older page), and a body that is not JSON: the renewal works.
  for (const raw of [undefined, "not json at all"]) {
    const plain = await lease(undefined, raw === undefined ? undefined : raw);
    assert.equal(plain.status, 200, raw === undefined ? "no body" : "a body that is not JSON");
  }
});

test("?perf=1 answers the server's phase ring; the default snapshot stays small", async (t) => {
  const { GET } = await jiti.import("./debug/route.ts");
  const { serverPerf } = await jiti.import("../../../lib/server-perf.ts");
  // The snapshot reads the runtime over its transport; the client's connection is
  // the process's own, and a test that leaves it open keeps the test alive.
  const { closeRuntimeClient } = await jiti.import("../../../lib/runtime-client.ts");
  t.after(() => closeRuntimeClient());
  serverPerf().clear();

  const plain = JSON.parse(await (await GET(new Request("http://localhost/api/agent/debug"))).text());
  assert.equal(plain.server.perf, undefined, "the panel's two-second poll carries no ring");

  // Recorded after the plain read: that read's own runtime calls are marks too, and
  // the ring's recent window is counted from the newest. The point of the assertion
  // is the shape of a stream mark, not that it is the oldest thing on the machine.
  serverPerf().record("runtime.rpc", 12.5, { method: "session.send" });
  serverPerf().record("runtime.event-stream", 60_000, { frames: 84, reconnects: 1 });

  const withPerf = JSON.parse(await (await GET(new Request("http://localhost/api/agent/debug?perf=1"))).text());
  assert.ok(withPerf.server.perf["runtime.rpc"], "the RPC round trip is summarised");
  assert.ok(withPerf.server.perf["runtime.rpc"].count >= 1);
  assert.equal(withPerf.server.perf["runtime.event-stream"].count, 1, "one mark per stream life");
  const streamMark = withPerf.server.perfRecent.find((mark) => mark.name === "runtime.event-stream");
  assert.equal(streamMark.meta.frames, 84, "a stream's mark carries its delivered events");
  assert.equal(streamMark.meta.reconnects, 1, "and the reconnect count it lived under");
});
