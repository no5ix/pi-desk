import assert from "node:assert/strict";
import test from "node:test";
import { createCustomUiRefreshCoordinator } from "./custom-ui-refresh.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("coalesces requests made before the scheduled render starts", async () => {
  const renders = [];
  const values = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => { throw error; },
  });
  coordinator.request();
  coordinator.request();
  coordinator.request();
  await flush();
  assert.equal(renders.length, 1);
  renders[0].resolve("ready");
  await flush();
  assert.deepEqual(values, ["ready"]);
  assert.equal(renders.length, 1);
  coordinator.cancel();
});

test("renders again after invalidations during an in-flight render and drops stale output", async () => {
  const renders = [];
  const values = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => { throw error; },
  });
  coordinator.request();
  await flush();
  coordinator.request();
  coordinator.request();
  renders[0].resolve("stale");
  await flush();
  assert.equal(renders.length, 2);
  assert.deepEqual(values, []);
  renders[1].resolve("fresh");
  await flush();
  assert.deepEqual(values, ["fresh"]);
  assert.equal(renders.length, 2);
  coordinator.cancel();
});

test("coalesces rapid updates across consecutive renders without an extra loop", async () => {
  const renders = [];
  const values = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => { throw error; },
  });
  coordinator.request();
  await flush();
  coordinator.request();
  coordinator.request();
  renders[0].resolve("one");
  await flush();
  assert.equal(renders.length, 2);
  coordinator.request();
  coordinator.request();
  renders[1].resolve("two");
  await flush();
  assert.equal(renders.length, 3);
  renders[2].resolve("three");
  await flush();
  assert.deepEqual(values, ["three"]);
  assert.equal(renders.length, 3);
  coordinator.cancel();
});

test("recovers after a failed render and retries a pending invalidation once", async () => {
  const renders = [];
  const errors = [];
  const values = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => errors.push(error),
  });
  coordinator.request();
  await flush();
  coordinator.request();
  renders[0].reject(new Error("render failed"));
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(renders.length, 2);
  renders[1].resolve("recovered");
  await flush();
  assert.deepEqual(values, ["recovered"]);
  coordinator.request();
  await flush();
  assert.equal(renders.length, 3);
  renders[2].resolve("next");
  await flush();
  assert.deepEqual(values, ["recovered", "next"]);
  coordinator.cancel();
});

test("cancellation prevents pending and in-flight follow-up renders", async () => {
  const renders = [];
  const values = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => { throw error; },
  });
  coordinator.request();
  coordinator.cancel();
  await flush();
  assert.equal(renders.length, 0);

  const second = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: () => { const d = deferred(); renders.push(d); return d.promise; },
    onRender: (value) => values.push(value),
    onError: (error) => { throw error; },
  });
  second.request();
  await flush();
  second.request();
  second.cancel();
  renders[0].resolve("late");
  await flush();
  assert.equal(renders.length, 1);
  assert.deepEqual(values, []);
});

test("does not retry a failed render without a new invalidation", async () => {
  let attempts = 0;
  const errors = [];
  const coordinator = createCustomUiRefreshCoordinator({
    isDisposed: () => false,
    render: async () => { attempts += 1; throw new Error("persistent failure"); },
    onRender: () => assert.fail("a failed render must not publish"),
    onError: (error) => errors.push(error),
  });
  coordinator.request();
  await flush();
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  await flush();
  assert.equal(attempts, 1);
  coordinator.request();
  await flush();
  assert.equal(attempts, 2);
  assert.equal(errors.length, 2);
  coordinator.cancel();
});
