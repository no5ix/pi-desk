import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SOCKET_PATH_LENGTH,
  RUNTIME_ENDPOINT_FILE_VERSION,
  agentDirFromEnv,
  cleanStaleSocket,
  endpointPathFor,
  isEndpointRecord,
  readRuntimeEndpoint,
  runtimeInstanceKey,
  runtimePaths,
  socketHasLiveListener,
  socketNameFor,
  socketOccupantReason,
  socketPathFor,
  staleRuntimeEndpointReason,
} from "./runtime-endpoint.ts";
import {
  RUNTIME_ENDPOINT_STALE_MS,
  RUNTIME_EVENT_TYPES,
  RUNTIME_METHODS,
  RUNTIME_MUTATING_METHODS,
  RUNTIME_MAX_RESPONSE_BYTES,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REPLAY_GAP_EVENT,
  RUNTIME_REQUEST_TIMEOUT_MS,
  RUNTIME_STREAM_HEARTBEAT_MS,
  encodeRuntimeEventFrame,
  isMutatingMethod,
  isRuntimeEventFrame,
  isRuntimeMethod,
  parseRuntimeEventFrame,
  runtimeError,
  wireSafe,
} from "./runtime-protocol.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (relative) => readFileSync(`${repoRoot}${relative}`, "utf8");

test("the protocol is one version, and the method list is the contract both sides compile against", () => {
  assert.equal(RUNTIME_PROTOCOL_VERSION, 1);
  for (const name of [
    "health", "info", "status", "events.replay", "runtime.shutdown",
    "sessions.list", "sessions.running", "sessions.enforceIdleCap", "tasks.snapshots",
    "session.start", "session.command", "session.state", "session.lease", "session.shutdown",
    "session.chatAccess", "session.manager", "session.autoName", "session.entries", "session.liveRead",
    "subagent.get", "subagent.abort", "subagent.steer",
    "backgroundTasks.snapshot", "backgroundTasks.stop", "backgroundTasks.stopAll", "backgroundTasks.running",
    "debug.sessions", "debug.starting", "debug.lifecycle",
  ]) {
    assert.ok(isRuntimeMethod(name), `${name} is in the contract`);
  }
  assert.equal(isRuntimeMethod("session.selfDestruct"), false);
  // Prompt, steer and abort are one method: the wrapper's own command channel. The runtime owns the
  // queue, so the web process never learns a second way to talk to a session.
  assert.ok(isRuntimeMethod("session.command"));
  // A mutating method is the class that gets an idempotency key: a prompt the web process sent,
  // lost its reply to a disconnect, and is about to retry must not run twice.
  for (const name of RUNTIME_MUTATING_METHODS) {
    assert.ok(isRuntimeMethod(name), `${name} is a real method`);
    assert.equal(isMutatingMethod(name), true);
  }
  assert.equal(RUNTIME_MUTATING_METHODS.includes("session.command"), true);
  assert.equal(RUNTIME_MUTATING_METHODS.includes("runtime.shutdown"), true);
  assert.equal(isMutatingMethod("sessions.list"), false);
  assert.ok(RUNTIME_METHODS.length >= RUNTIME_MUTATING_METHODS.length);
});

test("the replay gap is the web's own repair signal, never the runtime's", () => {
  // The runtime answers a replay with `gap: true`; the web raises this event to its own session
  // listeners so a page re-snapshots from the authoritative routes. A partial timeline shown as a
  // complete conversation is the failure this prevents.
  assert.ok(RUNTIME_REPLAY_GAP_EVENT.startsWith("pi_web"), "the gap event is a web event");
  assert.ok(!RUNTIME_METHODS.includes(RUNTIME_REPLAY_GAP_EVENT));
});

test("an event frame crosses the wire with its sequence, and a malformed frame is refused", () => {
  const frame = {
    seq: 7, runtimeId: "rt-1", sessionId: "abc", type: "session_event", at: 1234,
    payload: { event: "message_update" },
  };
  const encoded = encodeRuntimeEventFrame(frame);
  // The frame carries an SSE `id:` line: a browser's EventSource reports the last id it saw on
  // reconnect, and that is the sequence the runtime replays from.
  assert.match(encoded, /^id: 7\ndata: /);
  assert.deepEqual(parseRuntimeEventFrame(encoded.split("\n").find((line) => line.startsWith("data: ")).slice(6)), frame);
  assert.equal(isRuntimeEventFrame(frame), true);
  assert.equal(parseRuntimeEventFrame("not json"), null);
  assert.equal(parseRuntimeEventFrame(": keepalive"), null, "an SSE comment is not a frame");
  // A frame without its sequence cannot be replayed from, so a partial record is refused rather
  // than delivered: the client would apply news it cannot place in the stream.
  assert.equal(isRuntimeEventFrame({ seq: "seven", sessionId: "a", type: "session_event", at: 1, runtimeId: "r", payload: null }), false);
  assert.equal(isRuntimeEventFrame({ sessionId: "a", type: "session_event", at: 1, runtimeId: "r", payload: null }), false);
  assert.equal(isRuntimeEventFrame({ seq: 1, sessionId: "a", type: "session_event", at: 1, payload: null }), false);
  assert.equal(isRuntimeEventFrame("a frame is an object"), false);
  // The kinds themselves are the sender's contract: the runtime publishes these, and the web
  // mirror applies them. An unknown kind is not an event the page can render.
  assert.ok(RUNTIME_EVENT_TYPES.includes("session_event"));
  assert.ok(RUNTIME_EVENT_TYPES.includes("replay_gap"));
  assert.ok(!RUNTIME_EVENT_TYPES.includes("not_a_kind_of_news"));
});

test("a runtime error keeps a code, so the web can tell a refusal from a disconnected runtime", () => {
  const missing = runtimeError("session_not_found", "no session abc");
  assert.equal(missing.code, "session_not_found");
  assert.equal(missing.message, "no session abc");
  assert.ok(runtimeError("protocol_mismatch", "version").code === "protocol_mismatch");
  assert.ok(runtimeError("timeout", "too slow").retryable !== true);
});

test("a wire-safe answer carries data, not live objects", () => {
  const plain = { a: 1, list: [1, "x", null, { ok: true }], name: "s" };
  assert.deepEqual(wireSafe(plain), plain);
  const withFunctions = { session: { send() { return 1; } }, ok: true };
  const cleaned = wireSafe(withFunctions);
  assert.deepEqual(cleaned, { session: {}, ok: true });
  assert.equal(wireSafe({ big: 10n, ok: true }).big, "10", "a bigint has no JSON form; the safe answer is its text");
  assert.equal(wireSafe({ fn: () => 1 }).fn, undefined);
});

test("a wire-safe answer keeps a deep tree whole, because a session tree is as deep as the session", () => {
  // SessionManager.getTree() nests one node per entry, so a normal session is a chain thousands of
  // nodes deep. A depth cap that replaces `children` with a marker string is a silent truncation of
  // the tree, and the routes that project it read the marker as a node.
  //
  // (Nothing this deep may go on the socket either: JSON.stringify recurses, and a 5000-level chain
  // overflows the stack while serializing. That is the runtime's wire format's problem, and
  // lib/session-tree-wire.test.mjs pins the flat format that solves it. This test is about the
  // sanitizer, which must not rewrite data it is only meant to make JSON-shaped.)
  const DEPTH = 5000;
  const leaf = { entry: { id: "leaf", type: "message" }, children: [] };
  let node = leaf;
  for (let i = 0; i < DEPTH; i++) node = { entry: { id: `n${i}`, type: "message" }, children: [node] };

  const cleaned = wireSafe({ tree: [node] });

  let walked = cleaned.tree[0];
  let hops = 0;
  const markers = [];
  while (walked.children.length === 1) {
    walked = walked.children[0];
    hops += 1;
    if (typeof walked.children === "string") markers.push(walked.children);
  }
  assert.deepEqual(markers, [], "no node was replaced by a marker string");
  assert.equal(hops, DEPTH, "the deepest node is reached by the same number of children as the source");
  assert.equal(walked.entry.id, "leaf");
  assert.deepEqual(walked.children, []);
});

test("a shared reference is not a cycle: the same entry arrives in `entries` and in `tree`", () => {
  // session.manager answers both getEntries() and getTree(), and the SDK's tree nodes hold the very
  // entry objects the entries array holds. Marking the second arrival as circular replaced every
  // tree node's entry with the text "[circular]".
  const entry = { id: "e1", type: "message", message: { role: "user", content: "hello" } };
  const answer = { entries: [entry], tree: [{ entry, children: [] }] };

  const cleaned = wireSafe(answer);
  assert.deepEqual(cleaned.entries[0], entry);
  assert.equal(cleaned.tree[0].entry.id, "e1");
  assert.deepEqual(cleaned.tree[0].entry.message, entry.message);
  assert.deepEqual(cleaned.tree[0].children, []);
});

test("a real cycle stops the walk and says what it was", () => {
  const node = { entry: { id: "loop" }, children: [] };
  node.children.push(node);
  const cleaned = wireSafe(node);
  assert.equal(cleaned.entry.id, "loop");
  assert.equal(cleaned.children[0], "[circular]");

  // A cycle deeper in the answer is still a cycle, and the walk out of it is finite.
  const parent = { a: { b: { c: {} } } };
  parent.a.b.c.back = parent.a;
  assert.equal(wireSafe(parent).a.b.c.back, "[circular]");
});

test("a wire-safe walk survives a tree no call stack would: 50k levels, iterative", () => {
  const DEPTH = 50_000;
  let node = { entry: { id: "bottom" }, children: [] };
  for (let i = 0; i < DEPTH; i++) node = { entry: { id: `n${i}` }, children: [node] };
  const cleaned = wireSafe(node);
  let hops = 0;
  let walked = cleaned;
  while (walked.children.length === 1) { walked = walked.children[0]; hops += 1; }
  assert.equal(hops, DEPTH);
  assert.equal(walked.entry.id, "bottom");
});

test("the wire format is the transport's size limit's problem, not the sanitizer's", () => {
  // The cap that protects the wire is the one that names the answer: a too-large response is
  // payload_too_large at the transport, so the sanitizer never rewrites legitimate data.
  assert.ok(RUNTIME_MAX_RESPONSE_BYTES >= 16 * 1024 * 1024);
  assert.match(read("lib/runtime-ipc.ts"), /payload_too_large/, "the transport names an oversized answer");
  assert.equal(RUNTIME_METHODS.includes("session.manager"), true, "the live session view is a named method, and its answer is data");
});

test("the runtime's own timings are shorter than a request's patience", () => {
  assert.ok(RUNTIME_STREAM_HEARTBEAT_MS < RUNTIME_REQUEST_TIMEOUT_MS);
  assert.ok(RUNTIME_STREAM_HEARTBEAT_MS >= 5_000, "a heartbeat is not a spinner");
});

test("one runtime per checkout: the key is a resolved project root, and the endpoint lives beside the logs", () => {
  const env = { PI_CODING_AGENT_DIR: "/tmp/agent-dir" };
  const { stateDir, socketDir } = runtimePaths(env);
  assert.equal(stateDir, "/tmp/agent-dir/pi-desk/runtime");
  assert.ok(socketDir.length <= 48, `the socket directory is short for the sun_path limit (${socketDir})`);

  const a = runtimeInstanceKey(repoRoot, env);
  assert.equal(a, runtimeInstanceKey(`${repoRoot}/`, env), "a trailing separator is the same checkout");
  assert.equal(a, runtimeInstanceKey(`${repoRoot}/lib/..`, env), "a symlinked path in is the same checkout");
  assert.notEqual(a, runtimeInstanceKey("/tmp", env));
  assert.equal(runtimeInstanceKey(repoRoot, { ...env, PI_RUNTIME_INSTANCE_KEY: "named" }), "named");

  const endpoint = endpointPathFor(a, env);
  assert.ok(endpoint.startsWith(stateDir), "the endpoint record is in the runtime's own directory");
  assert.match(endpoint, /endpoint-[0-9a-f-]+\.json$/);
  assert.ok(readRuntimeEndpoint("no-such-key", env) === null, "a missing record reads as null, not a throw");
});

test("a socket path fits the platform limit, because a long path means no runtime at all", () => {
  const env = { PI_CODING_AGENT_DIR: "/tmp/agent-dir" };
  const path = socketPathFor(runtimeInstanceKey(repoRoot, env), env);
  if (process.platform === "win32") {
    assert.equal(path, null, "Windows goes to loopback TCP by default");
    return;
  }
  assert.ok(path, "a POSIX host gets a Unix socket");
  assert.ok(path.length <= MAX_SOCKET_PATH_LENGTH, `the bound path fits the limit (${path.length})`);
});

test("an endpoint record is only trusted when its process is alive and its heartbeat is recent", () => {
  const record = {
    version: RUNTIME_ENDPOINT_FILE_VERSION,
    protocol: 1,
    key: "abc123",
    runtimeId: "11111111-2222-3333-4444-555555555555",
    pid: 4242,
    cwd: "/checkout",
    projectRoot: "/checkout",
    startedAt: 1_000,
    heartbeatAt: 10_000,
    token: "t",
    transport: "unix",
    socketPath: "/tmp/x.sock",
    host: null,
    port: null,
  };
  assert.equal(isEndpointRecord(record), true);
  assert.equal(isEndpointRecord({ ...record, token: 7 }), false);
  assert.equal(isEndpointRecord({ ...record, transport: "quic" }), false);
  assert.equal(isEndpointRecord({ ...record, socketPath: null }), false, "a Unix record without a socket path is no address");
  assert.equal(isEndpointRecord({ ...record, key: undefined }), false, "a record that does not name its checkout cannot be matched to one");

  // Liveness is the operating system's answer, not a flag: a record whose pid is this process is
  // live, a pid nobody holds is stale, and a heartbeat that stopped is stale even when the pid is
  // alive - a runtime stuck in a synchronous SDK call beats no more, and its socket is a door into
  // a process that cannot answer.
  const now = record.heartbeatAt + 1_000;
  // The liveness rule probes the transport too, so the record these checks run on is a TCP one:
  // a Unix record naming a socket file that does not exist is stale by that fact alone, which is
  // the point (a leftover socket file after a crash is a door into whoever owns that inode next).
  const live = { ...record, pid: process.pid, transport: "tcp", socketPath: null, host: "127.0.0.1", port: 43123 };
  assert.equal(staleRuntimeEndpointReason(live, { now }), null, "alive and beating");
  assert.match(staleRuntimeEndpointReason({ ...live, pid: 2_147_483_647 }, { now }) ?? "", /not running/);
  // A heartbeat that stopped is stale even while the pid is alive: a runtime stuck in a synchronous
  // SDK call beats no more, and its socket is a door into a process that cannot answer. The rule
  // spares a runtime that has only just started - it beats on its own clock and the first beat is a
  // while after boot - so this record is one that booted long ago and went quiet long ago too.
  const quiet = { ...live, startedAt: 1, heartbeatAt: 1 };
  const muchLater = record.heartbeatAt + RUNTIME_ENDPOINT_STALE_MS * 2;
  assert.match(staleRuntimeEndpointReason(quiet, { now: muchLater }) ?? "", /heartbeat/);
  // The same silence a moment after boot is not called stale, and that is deliberate.
  assert.equal(staleRuntimeEndpointReason({ ...live, startedAt: record.heartbeatAt, heartbeatAt: record.heartbeatAt }, { now: record.heartbeatAt + 1_000 }), null);
  assert.match(staleRuntimeEndpointReason({ ...live, protocol: RUNTIME_PROTOCOL_VERSION + 5 }, { now }) ?? "", /protocol/);
  assert.match(staleRuntimeEndpointReason({ ...live, version: 99 }, { now }) ?? "", /version/);
});

test("the supervisor and the web client compute the same key, state dir, and endpoint path", async () => {
  // bin/runtime.mjs is plain JavaScript so a bare `node bin/runtime.mjs start` works on any Node
  // and on a tree whose dependencies are missing, and lib/runtime-endpoint.ts is the TypeScript
  // side the web process uses. Two implementations of one layout drift, and the failure is
  // invisible: a runtime that writes its endpoint where the web process does not look is reported
  // as "not running" while it is working perfectly. So the two are compared, by computation.
  const supervisor = await import(new URL("../bin/runtime.mjs", import.meta.url).pathname);
  const env = { PI_CODING_AGENT_DIR: "/tmp/agent-dir" };

  assert.equal(supervisor.runtimeStateDir(env), runtimePaths(env).stateDir, "one state directory");
  for (const cwd of [repoRoot, "/tmp", `${repoRoot}/lib/..`, `${repoRoot}/`]) {
    assert.equal(supervisor.runtimeKeyFor(cwd), runtimeInstanceKey(cwd, env), `the same key for ${cwd}`);
  }
  const key = supervisor.runtimeKeyFor(repoRoot);
  assert.equal(
    supervisor.runtimeEndpointPath(repoRoot, env),
    endpointPathFor(key, env),
    "the supervisor and the client open the same endpoint file",
  );

  // The socket too. The supervisor is the one that decides "nothing is running, start one", and the
  // runtime is the one that binds: if the two compute different paths, the supervisor probes a
  // socket nothing binds and spawns a runtime that binds another, and a second runtime is born over
  // a first one's live address.
  if (process.platform !== "win32") {
    for (const cwd of [repoRoot, "/tmp"]) {
      assert.equal(
        supervisor.runtimeSocketPath(cwd, env),
        socketPathFor(supervisor.runtimeKeyFor(cwd), env),
        `the same socket for ${cwd}`,
      );
    }
  }

  // And each side reaches the layout through a module of its own: the launcher imports nothing from
  // the app, the web side never spawns a process by hand.
  const main = read("runtime/main.ts");
  for (const name of ["runtimeInstanceKey", "writeRuntimeEndpoint", "socketPathFor", "generateRuntimeToken"]) {
    assert.match(main, new RegExp(`\\b${name}\\b`), `the runtime writes its record through ${name}`);
  }
  const client = read("lib/runtime-client.ts");
  assert.match(client, /readRuntimeEndpoint|endpointPathFor/, "the web client reads through the endpoint module");
});

test("every launcher starts the runtime, and says in one line how to run without it", () => {
  // The web process is disposable. It is only disposable if it is not the thing holding the
  // sessions, so every entry point that starts Next also starts the runtime.
  const launchers = ["scripts/dev-server.mjs", "scripts/web-dev.mjs", "scripts/start-server.mjs", "scripts/lan-server.mjs"];
  for (const file of launchers) {
    const text = read(file);
    assert.match(text, /ensureRuntime/, `${file} starts the runtime`);
    assert.match(text, /no-runtime/, `${file} can be told not to`);
  }
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.scripts.runtime, "npm run runtime");
  assert.ok(pkg.scripts["runtime:status"], "npm run runtime:status");
  assert.ok(pkg.scripts["runtime:stop"], "npm run runtime:stop");
  assert.match(pkg.scripts["dev:runtime"] ?? "", /--foreground/);
});

test("two state directories never share a socket path", () => {
  // The endpoint record is keyed by the project root and lives in the state directory, and the
  // socket lived in a per-user directory named by the root alone. Two checkouts with different
  // PI_CODING_AGENT_DIR (the app, and a test run with its own scratch agent directory) therefore
  // shared one socket while each of them read "no endpoint record" in its own directory: the second
  // bind unlinked the first one's address, the first runtime kept running with clients connected to
  // an inode that answered nobody, and every web call came back `unauthorized`. The socket name now
  // carries the state directory, so the socket namespace is exactly as wide as the record namespace.
  const key = runtimeInstanceKey(repoRoot);
  const a = { PI_CODING_AGENT_DIR: "/tmp/pi-desk-a" };
  const b = { PI_CODING_AGENT_DIR: "/tmp/pi-desk-b" };
  const pathA = socketPathFor(key, a);
  const pathB = socketPathFor(key, b);
  if (process.platform === "win32") {
    assert.equal(pathA, null);
    return;
  }
  assert.ok(pathA && pathB);
  assert.notEqual(pathA, pathB, "the same project root in two state directories gets two sockets");
  assert.ok(pathA.length <= MAX_SOCKET_PATH_LENGTH, `the bound path still fits (${pathA.length})`);
  assert.ok(pathB.length <= MAX_SOCKET_PATH_LENGTH, `the bound path still fits (${pathB.length})`);
  // The file name says which checkout and which record owns it, so a socket in `ls` is readable.
  assert.equal(socketNameFor(key, a), pathA.split("/").pop());
  assert.match(pathA, new RegExp(`r${key}-[0-9a-f]{8}\\.sock$`), "the key and a state-dir tag");
  // The tag follows the record: point one environment at the other's state directory and the socket
  // is the same file, because the record it guards is the same record.
  assert.equal(socketPathFor(key, { ...b, PI_RUNTIME_STATE_DIR: runtimePaths(a).stateDir }), pathA);
});

test("a socket a live process is listening on is never removed", async () => {
  // The rule that broke the app: "no record of mine, so it is stale, so unlink it". A record lives in
  // one state directory; a listener is a fact about the operating system. Ask the operating system.
  const dir = mkdtempSync("/tmp/pdk-");
  // A Unix socket path has 104 bytes on macOS, so the fixture is built in the shortest root there is.
  const socketPath = join(dir, "live.sock");
  const server = createServer((socket) => socket.end());
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, resolveListen);
  });
  try {
    assert.equal(await socketHasLiveListener(socketPath), true, "a connect to a listener succeeds");
    const occupant = await socketOccupantReason(socketPath);
    assert.ok(occupant, "the socket is occupied, and it is named");
    assert.match(occupant, /live listener answers it/);
    assert.deepEqual(await cleanStaleSocket(socketPath), [], "a live socket is never unlinked");
    assert.ok(existsSync(socketPath), "and the file is still there for its owner");

    // The other half of the rule: a file whose process is gone is a door into whoever binds it next,
    // and it is removed so a fresh runtime can bind. `server.close()` unlinks the socket it created,
    // so the leftover is written at the same path: the shape a killed runtime leaves behind.
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });
    writeFileSync(socketPath, "leftover\n", "utf8");
    assert.equal(await socketHasLiveListener(socketPath), false, "a leftover file answers no listener");
    assert.equal(await socketOccupantReason(socketPath), null);
    assert.deepEqual(await cleanStaleSocket(socketPath), [socketPath]);
    assert.ok(!existsSync(socketPath), "the stale socket is gone, and the next runtime can bind");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
