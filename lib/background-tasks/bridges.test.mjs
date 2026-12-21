import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The bridges: one host client per live conversation, the panel's only way to the extension.
 *
 * The registry is the app's own state, so it is the app's responsibility to keep it honest: a
 * bridge is created when a conversation starts, released when it closes, replaced (with its
 * client disposed) when a conversation is recreated, and a bridge that leaks is a client that
 * keeps two listeners on a bus whose extension is gone.
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  attachBackgroundTasksBridge,
  getBackgroundTasksBridge,
  listBackgroundTasksBridges,
  listBackgroundTasksBridgesForCwd,
  releaseAllBackgroundTasksBridges,
  releaseBackgroundTasksBridge,
  readBackgroundTaskCountsFresh,
  readBackgroundTaskWatchFacts,
  subscribeBackgroundTasksBridgeRegistry,
} = await jiti.import("./bridges.ts");
const {
  BG_HOST_CHANGED_SCHEMA,
  BG_HOST_REQUEST_CHANNEL,
  BG_HOST_RESPONSE_CHANNEL,
  BG_HOST_RESPONSE_SCHEMA,
} = await jiti.import("./protocol.ts");
const { backgroundTasksRunningCount, recordBackgroundTasksRunning } = await jiti.import("./running-index.ts");

function createEventBus() {
  const handlers = new Map();
  return {
    emit(channel, data) {
      for (const handler of [...(handlers.get(channel) ?? [])]) handler(data);
    },
    on(channel, handler) {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((entry) => entry !== handler));
    },
    listenerCount(channel) {
      return (handlers.get(channel) ?? []).length;
    },
  };
}

test.beforeEach(() => releaseAllBackgroundTasksBridges());
test.afterEach(() => releaseAllBackgroundTasksBridges());

test("a bridge is keyed by the conversation and found by its project", () => {
  const a = attachBackgroundTasksBridge("s-1", "/repo", createEventBus());
  const b = attachBackgroundTasksBridge("s-2", "/repo", createEventBus());
  attachBackgroundTasksBridge("s-3", "/other", createEventBus());

  assert.equal(getBackgroundTasksBridge("s-1")?.sessionId, "s-1");
  assert.equal(getBackgroundTasksBridge("s-1")?.cwd, "/repo");
  assert.equal(getBackgroundTasksBridge("s-9"), undefined);
  assert.deepEqual(listBackgroundTasksBridgesForCwd("/repo").map((bridge) => bridge.sessionId), ["s-1", "s-2"]);
  assert.deepEqual(listBackgroundTasksBridgesForCwd("/repo/nested").map((bridge) => bridge.sessionId), [],
    "a project's registries are its own; a nested path is a different project");
  assert.equal(listBackgroundTasksBridges().length, 3);
  assert.ok(a.createdAt <= b.createdAt);
  assert.equal(releaseBackgroundTasksBridge("s-1"), true);
  assert.equal(releaseBackgroundTasksBridge("s-1"), false, "releasing a bridge that is gone answers false");
  assert.equal(getBackgroundTasksBridge("s-1"), undefined);
});

test("a bridge that is replaced disposes the client it is replacing", async () => {
  const first = attachBackgroundTasksBridge("s-1", "/repo", createEventBus());
  const bus = createEventBus();
  const second = attachBackgroundTasksBridge("s-1", "/repo", bus);
  assert.notEqual(first.client, second.client);
  assert.equal(listBackgroundTasksBridges().length, 1, "one bridge per conversation");
  await assert.rejects(first.client.list(), (error) => {
    assert.equal(error.code, "DISPOSED");
    return true;
  });
  assert.equal(bus.listenerCount("pi-background-tasks:host:response:v1"), 1);
  assert.equal(bus.listenerCount("pi-background-tasks:host:changed:v1"), 1);
});

test("releasing a bridge closes its listeners, so a closed conversation is not a reader", () => {
  const bus = createEventBus();
  const bridge = attachBackgroundTasksBridge("s-1", "/repo", bus);
  assert.equal(bus.listenerCount("pi-background-tasks:host:response:v1"), 1);
  assert.equal(bus.listenerCount("pi-background-tasks:host:changed:v1"), 1);
  releaseBackgroundTasksBridge("s-1");
  assert.equal(bus.listenerCount("pi-background-tasks:host:response:v1"), 0);
  assert.equal(bus.listenerCount("pi-background-tasks:host:changed:v1"), 0);
  assert.equal(releaseAllBackgroundTasksBridges(), 0);

  attachBackgroundTasksBridge("s-2", "/repo", bus);
  attachBackgroundTasksBridge("s-3", "/repo", bus);
  assert.equal(releaseAllBackgroundTasksBridges(), 2);
  assert.equal(listBackgroundTasksBridges().length, 0);
  assert.equal(bridge.sessionId, "s-1");
});

test("the registry tells its watchers, and a watcher that throws does not stop the rest", () => {
  const seen = [];
  const off = subscribeBackgroundTasksBridgeRegistry(() => seen.push("a"));
  const broken = subscribeBackgroundTasksBridgeRegistry(() => {
    throw new Error("a pump that exploded");
  });
  const also = subscribeBackgroundTasksBridgeRegistry(() => seen.push("b"));
  attachBackgroundTasksBridge("s-1", "/repo", createEventBus());
  assert.deepEqual(seen, ["a", "b"]);
  releaseBackgroundTasksBridge("s-1");
  assert.deepEqual(seen, ["a", "b", "a", "b"]);
  off();
  broken();
  also();
  attachBackgroundTasksBridge("s-2", "/repo", createEventBus());
  // Every watcher unsubscribed: the registry keeps telling, and nobody is left listening.
  assert.deepEqual(seen, ["a", "b", "a", "b"], "a listener that unsubscribed is not called again");
  releaseAllBackgroundTasksBridges();
});
test("a late lease answer never rolls back the running state a change frame already applied", async () => {
  const bus = createEventBus();
  let respondSubscribe = null;
  bus.on(BG_HOST_REQUEST_CHANNEL, (request) => {
    const respond = (ok, resultOrError) => bus.emit(BG_HOST_RESPONSE_CHANNEL, {
      schema_version: BG_HOST_RESPONSE_SCHEMA,
      request_id: request.request_id,
      operation: request.operation,
      ok,
      ...(ok ? { result: resultOrError } : { error: resultOrError }),
    });
    if (request.operation === "subscribe") {
      respondSubscribe = (facts) => respond(true, {
        leaseId: "lease-1",
        activationId: "activation-1",
        sessionId: "s-late",
        ...facts,
      });
      return;
    }
    respond(true, {
      activationId: "activation-1",
      sessionId: "s-late",
      revision: 5,
      observedAt: Date.now(),
      counts: { running: 1 },
      tasks: [],
      nextCursor: null,
    });
  });

  const bridge = attachBackgroundTasksBridge("s-late", "/repo", bus);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(respondSubscribe, "the bridge leases with its listener");

  // The news the extension published first: a task started (revision 5). The chip, the sidebar
  // mark and the idle valve's `background_tasks` retention all read this record.
  bus.emit("pi-background-tasks:host:changed:v1", {
    schema_version: BG_HOST_CHANGED_SCHEMA,
    kind: "changed",
    activationId: "activation-1",
    sessionId: "s-late",
    revision: 5,
    observedAt: Date.now(),
    counts: { running: 1 },
  });
  assert.equal(backgroundTasksRunningCount("s-late"), 1, "the running mark is recorded");

  // The lease answer that started before that frame lands late with the pre-start counts. It
  // bypasses the client's change-frame de-duplication (`isNewBgChangeFrame` gates `onChanges`,
  // not `onCounts`), so the bridge's own revision watermark is what keeps it from erasing the
  // running mark — and with it the idle valve's reason to keep the wrapper loaded over the 5s
  // page-release grace (the task of a released wrapper is SIGTERM'd at shutdown).
  respondSubscribe({ revision: 4, observedAt: Date.now(), counts: { running: 0 } });
  // The lease answer resolves its promise in a microtask. Asserting on the same tick reads
  // the state before the late answer is applied — the vacuous pass that let the erase live in
  // production (the announcer of session 01a282a4 read a running index this race had zeroed,
  // and said "the task ended" at 13:35:20 while the build still ran).
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(backgroundTasksRunningCount("s-late"), 1, "the stale lease answer cannot erase the running mark");

  // A newer revision of the same activation stays news and applies as usual.
  bus.emit("pi-background-tasks:host:changed:v1", {
    schema_version: BG_HOST_CHANGED_SCHEMA,
    kind: "changed",
    activationId: "activation-1",
    sessionId: "s-late",
    revision: 6,
    observedAt: Date.now(),
    counts: { running: 0, completed: 1 },
  });
  assert.equal(backgroundTasksRunningCount("s-late"), 0, "the settle frame moves the mark as usual");
  void bridge;
});

test("a supervisor watch waits for the host ready frame before reading the task registry", async () => {
  const bus = createEventBus();
  const operations = [];
  let ready = false;
  bus.on(BG_HOST_REQUEST_CHANNEL, (request) => {
    operations.push(request.operation);
    const respond = (ok, resultOrError) => bus.emit(BG_HOST_RESPONSE_CHANNEL, {
      schema_version: BG_HOST_RESPONSE_SCHEMA,
      request_id: request.request_id,
      operation: request.operation,
      ok,
      ...(ok ? { result: resultOrError } : { error: resultOrError }),
    });
    if (request.operation === "subscribe") {
      if (!ready) {
        respond(false, { code: "UNAVAILABLE", message: "the background-task host interface has no initialized session context yet; wait for its ready frame" });
        return;
      }
      respond(true, {
        leaseId: "lease-1",
        activationId: "activation-1",
        sessionId: "s-ready",
        revision: 0,
        observedAt: Date.now(),
        counts: { running: 1 },
      });
      return;
    }
    if (request.operation === "list") {
      respond(true, {
        activationId: "activation-1",
        sessionId: "s-ready",
        revision: 0,
        observedAt: Date.now(),
        counts: { running: 1 },
        tasks: [],
        nextCursor: null,
      });
    }
  });

  const bridge = attachBackgroundTasksBridge("s-ready", "/repo", bus);
  // The eager lease attempt can precede session_start; that is an expected startup miss.
  await bridge.client.ensureLease();
  assert.equal(bridge.client.getState().ready, false);
  assert.equal(await readBackgroundTaskWatchFacts("s-ready", 1), null);
  assert.equal(operations.includes("list"), false, "no registry request is sent before ready");

  ready = true;
  const initialCounts = new Promise((resolve) => bridge.client.onCounts(resolve));
  bus.emit("pi-background-tasks:host:changed:v1", {
    schema_version: BG_HOST_CHANGED_SCHEMA,
    kind: "ready",
    activationId: "activation-1",
    sessionId: "s-ready",
    revision: 0,
    observedAt: Date.now(),
    counts: { running: 1 },
  });
  await initialCounts;

  const facts = await readBackgroundTaskWatchFacts("s-ready", 1);
  assert.equal(facts?.running, 1);
  assert.equal(operations.filter((operation) => operation === "list").length, 1,
    "the registry is read after the ready frame has established the session context");
});

/** The host bus with its requests recorded, so a test answers each by id. */
function attachWithRecordedRequests(sessionId) {
  const bus = createEventBus();
  const requests = [];
  bus.on(BG_HOST_REQUEST_CHANNEL, (request) => requests.push(request));
  const bridge = attachBackgroundTasksBridge(sessionId, "/repo", bus);
  const respond = (request, result) => bus.emit(BG_HOST_RESPONSE_CHANNEL, {
    schema_version: BG_HOST_RESPONSE_SCHEMA,
    request_id: request.request_id,
    operation: request.operation,
    ok: true,
    result,
  });
  const refuse = (request) => bus.emit(BG_HOST_RESPONSE_CHANNEL, {
    schema_version: BG_HOST_RESPONSE_SCHEMA,
    request_id: request.request_id,
    operation: request.operation,
    ok: false,
    error: { code: "UNAVAILABLE", message: "extensions are not ready" },
  });
  const ready = (counts) => bus.emit("pi-background-tasks:host:ready:v1", {
    kind: "ready",
    activationId: "activation-1",
    sessionId,
    revision: 0,
    observedAt: Date.now(),
    counts,
  });
  return { bus, bridge, requests, respond, refuse, ready };
}

test("a fresh registry read answers the live count and repairs the running mark", async () => {
  const { bridge, requests, respond, ready } = attachWithRecordedRequests("s-fresh");
  // The extension's activation opened: without a `ready` frame the client stays unready and
  // every operation is a handshake, not the requested read.
  ready({ running: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const subscribe = requests.find((request) => request.operation === "subscribe");
  assert.ok(subscribe, "the bridge leases with its listener");
  respond(subscribe, {
    leaseId: "lease-1",
    activationId: "activation-1",
    sessionId: "s-fresh",
    revision: 1,
    observedAt: Date.now(),
    counts: { running: 0 },
    tasks: [],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.client.getState().leased, true);
  recordBackgroundTasksRunning("s-fresh", { running: 0, unseenFailed: 0, unseenKilled: 0 });
  assert.equal(backgroundTasksRunningCount("s-fresh"), 0, "the cache says nothing runs — the announcer must not trust it alone");

  const read = readBackgroundTaskCountsFresh("s-fresh");
  await new Promise((resolve) => setImmediate(resolve));
  const readRequest = requests.at(-1);
  assert.equal(readRequest.operation, "list", "the read asks the extension's registry directly");
  respond(readRequest, {
    activationId: "activation-1",
    sessionId: "s-fresh",
    revision: 2,
    observedAt: Date.now(),
    tasks: [{ id: "t1", label: "full build verify", status: "running", startedAt: Date.now(), unseen: false }],
    counts: { running: 3, unseenFailed: 0, unseenKilled: 0, completed: 0, failed: 0, killed: 0, total: 3 },
    nextCursor: null,
  });
  assert.equal(await read, 3, "the read answers what the registry says, not what the cache remembered");
  assert.equal(backgroundTasksRunningCount("s-fresh"), 3, "the running mark recovers with the read");
  assert.equal(releaseBackgroundTasksBridge("s-fresh"), true);
});

test("a bridge whose first lease is refused retries until the extension answers", async () => {
  const { bridge, requests, respond, refuse } = attachWithRecordedRequests("s-retry");
  await new Promise((resolve) => setImmediate(resolve));
  refuse(requests[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.client.getState().leased, false, "the refused lease leaves the bridge blind");

  // The first retry (1s) asks again, and this time the extension is awake. A lease that
  // failed with no `ready` frame behind it is otherwise never asked again — and a blind
  // bridge is a conversation whose completion notices are decided from "nothing running".
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const retry = requests.at(-1);
  assert.equal(retry.operation, "subscribe");
  respond(retry, {
    leaseId: "lease-1",
    activationId: "activation-1",
    sessionId: "s-retry",
    revision: 1,
    observedAt: Date.now(),
    counts: { running: 1 },
    tasks: [],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.client.getState().leased, true, "the retry's lease lands and the bridge stops being blind");
  assert.equal(backgroundTasksRunningCount("s-retry"), 1, "the running mark arrives with it");
  assert.equal(releaseBackgroundTasksBridge("s-retry"), true);
});

test("the watch snapshot preserves per-task command, age, and output measurements", async () => {
  const { bridge, requests, respond, ready } = attachWithRecordedRequests("s-task-facts");
  ready({ running: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  const subscribe = requests.find((request) => request.operation === "subscribe");
  assert.ok(subscribe);
  respond(subscribe, {
    leaseId: "lease-1",
    activationId: "activation-1",
    sessionId: "s-task-facts",
    revision: 1,
    observedAt: Date.now(),
    counts: { running: 2 },
    tasks: [],
  });
  await new Promise((resolve) => setImmediate(resolve));

  const read = readBackgroundTaskWatchFacts("s-task-facts", 2);
  await new Promise((resolve) => setImmediate(resolve));
  const list = requests.at(-1);
  assert.equal(list.operation, "list");
  const startedAt = Date.now() - 15_000;
  respond(list, {
    activationId: "activation-1",
    sessionId: "s-task-facts",
    revision: 2,
    observedAt: Date.now(),
    counts: { running: 2 },
    tasks: [
      {
        id: "build-task",
        name: "production build",
        command: "pnpm build",
        status: "running",
        startTime: startedAt,
        bytesWritten: 0,
        isAgent: false,
        timeoutSeconds: 600,
      },
      {
        id: "inspect-task",
        name: "git status",
        command: "git status --short",
        status: "running",
        startTime: Date.now() - 1_000,
        bytesWritten: 128,
        isAgent: false,
        timeoutSeconds: null,
      },
    ],
    nextCursor: null,
  });
  const facts = await read;
  assert.equal(facts?.tasks?.length, 2);
  assert.deepEqual(facts?.tasks?.map((task) => task.id), ["build-task", "inspect-task"]);
  assert.equal(facts?.tasks?.[0].command, "pnpm build");
  assert.equal(facts?.tasks?.[0].startTime, startedAt);
  assert.equal(facts?.tasks?.[0].bytesWritten, 0, "a silent build remains observable as running work");
  assert.equal(facts?.tasks?.[1].command, "git status --short");
  assert.equal(releaseBackgroundTasksBridge("s-task-facts"), true);
});
