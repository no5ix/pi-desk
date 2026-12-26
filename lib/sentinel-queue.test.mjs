import assert from "node:assert/strict";
import test from "node:test";
import { enqueueSentinelRequest } from "./sentinel-queue.mjs";

test("a cancelled queued Sentinel request resolves immediately and is skipped when its turn arrives", async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const first = enqueueSentinelRequest("worker-a", async () => {
    await firstGate;
    return "first";
  });

  const controller = new AbortController();
  let secondRan = false;
  const second = enqueueSentinelRequest("worker-a", async () => {
    secondRan = true;
    return "second";
  }, {
    signal: controller.signal,
    onAbort: () => "cancelled",
  });

  controller.abort();
  assert.equal(await Promise.race([
    second,
    new Promise((resolve) => setTimeout(() => resolve("still-waiting"), 50)),
  ]), "cancelled");

  releaseFirst();
  assert.equal(await first, "first");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondRan, false);
});

test("a rejected Sentinel request does not poison the worker queue", async () => {
  await assert.rejects(
    enqueueSentinelRequest("worker-b", async () => { throw new Error("review failed"); }),
    /review failed/,
  );
  assert.equal(await enqueueSentinelRequest("worker-b", async () => "next"), "next");
});

test("an already-aborted Sentinel request never starts its work", async () => {
  const controller = new AbortController();
  controller.abort();
  let ran = false;
  const result = await enqueueSentinelRequest("worker-c", async () => {
    ran = true;
    return "unexpected";
  }, {
    signal: controller.signal,
    onAbort: () => "cancelled",
  });
  assert.equal(result, "cancelled");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ran, false);
});
