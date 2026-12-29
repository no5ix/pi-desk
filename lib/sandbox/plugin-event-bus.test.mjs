import test from "node:test";
import assert from "node:assert/strict";
import { createPluginWorkerEventBus } from "./plugin-event-bus.ts";

function fakeBus() {
  const listeners = new Map();
  return {
    on(channel, handler) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(handler);
      return () => listeners.get(channel)?.delete(handler);
    },
    emit(channel, payload) {
      for (const handler of listeners.get(channel) ?? []) void handler(payload);
    },
    clear() { listeners.clear(); },
  };
}

test("an event reaches host and worker subscribers when both own the channel", async () => {
  const raw = fakeBus();
  const hostEvents = [];
  const workerEvents = [];
  raw.on("shared:event", (payload) => hostEvents.push(payload));
  const bus = createPluginWorkerEventBus({
    raw,
    hasWorkerSubscriber: (channel) => channel === "shared:event",
    emitToWorker: async (channel, payload) => workerEvents.push({ channel, payload }),
  });

  bus.emit("shared:event", { id: 1 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(hostEvents, [{ id: 1 }]);
  assert.deepEqual(workerEvents, [{ channel: "shared:event", payload: { id: 1 } }]);
});

test("host-only channels are not unnecessarily forwarded to the worker", async () => {
  const raw = fakeBus();
  const hostEvents = [];
  const workerEvents = [];
  raw.on("host:event", (payload) => hostEvents.push(payload));
  const bus = createPluginWorkerEventBus({
    raw,
    hasWorkerSubscriber: () => false,
    emitToWorker: async (...args) => workerEvents.push(args),
  });

  bus.emit("host:event", "payload");
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(hostEvents, ["payload"]);
  assert.deepEqual(workerEvents, []);
});

test("worker-originated emissions are delivered locally without being reclassified", () => {
  const raw = fakeBus();
  const seen = [];
  raw.on("worker:event", (payload) => seen.push(payload));
  const bus = createPluginWorkerEventBus({
    raw,
    hasWorkerSubscriber: () => true,
    emitToWorker: async () => { throw new Error("worker-originated events must not loop back"); },
  });

  bus.emitFromWorker("worker:event", 42);
  assert.deepEqual(seen, [42]);
  assert.equal(bus.isWorkerOrigin("worker:event"), false);
});


test("a synchronous worker bridge failure does not block host event delivery", () => {
  const raw = fakeBus();
  const hostEvents = [];
  const reported = [];
  raw.on("shared:event", (payload) => hostEvents.push(payload));
  const bus = createPluginWorkerEventBus({
    raw,
    hasWorkerSubscriber: () => true,
    emitToWorker: () => { throw new Error("bridge unavailable"); },
    onWorkerError: (error) => reported.push(error.message),
  });

  bus.emit("shared:event", "still-delivered");
  assert.deepEqual(hostEvents, ["still-delivered"]);
  assert.deepEqual(reported, ["bridge unavailable"]);
});
