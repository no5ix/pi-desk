import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

globalThis.window = new EventTarget();
globalThis.document = {
  getElementsByTagName: () => ({ length: 12 }),
  querySelectorAll: () => [],
};
Object.defineProperty(globalThis, "performance", {
  configurable: true,
  value: { memory: { usedJSHeapSize: 900, totalJSHeapSize: 950, jsHeapSizeLimit: 1_000 } },
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const retention = await jiti.import("@/lib/content-retention");
const memory = await jiti.import("@/lib/client-memory");

test("browser heap pressure releases registered deferred-content caches", () => {
  const cache = new retention.RetainedTextCache(4, 10_000);
  cache.set("expanded", "large retained payload", 500);
  retention.registerContentCache(cache);

  memory.sampleClientMemory({ messages: 20, queuedPrompts: 0 });
  assert.equal(cache.size(), 0, "the page's heap-pressure sample clears retained content");

  retention.unregisterContentCache(cache);
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { memory: { usedJSHeapSize: 500, totalJSHeapSize: 950, jsHeapSizeLimit: 1_000 } },
  });
  memory.sampleClientMemory({ messages: 20, queuedPrompts: 0 });
});

test("fallback pressure releases content when the browser exposes no heap counter", () => {
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { memory: undefined },
  });
  const cache = new retention.RetainedTextCache(4, 10_000);
  cache.set("expanded", "large retained payload", 500);
  retention.registerContentCache(cache);

  memory.sampleClientMemory({ messages: 1_500, queuedPrompts: 0 });
  assert.equal(cache.size(), 0, "the message-count fallback triggers bounded reclamation");

  retention.unregisterContentCache(cache);
});
