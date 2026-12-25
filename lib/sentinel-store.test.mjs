import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./sentinel-store.ts");
test("records round-trip and parent index is stable", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-store-")); const file = join(dir, "sentinels.json");
  store.writeSentinelRecord("worker-1", { sentinelSessionId: "sentinel-1", sessionFile: "/x/s.jsonl", updatedAt: 10 }, file);
  store.writeSentinelRecord("worker-2", { sentinelSessionId: "sentinel-2", sessionFile: null, updatedAt: 20 }, file);
  assert.equal(store.readSentinelRecord("worker-1", file).sentinelSessionId, "sentinel-1");
  assert.equal(store.sentinelParentIndex(file).get("sentinel-2"), "worker-2");
  const attached = store.attachSentinelRelations([{ id: "sentinel-1" }, { id: "worker-1" }], store.sentinelParentIndex(file), file);
  assert.deepEqual(attached[0].relation, { kind: "sentinel", parentSessionId: "worker-1", status: "idle" });
  assert.equal(attached[1].relation, undefined);
});
test("self-pair records are rejected", () => {
  assert.equal(store.parseSentinelRecords('{"sentinels":{"w":{"sentinelSessionId":"w","sessionFile":null,"updatedAt":1}}}').size, 0);
});
test("written file is valid JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-store-")); const file = join(dir, "sentinels.json");
  store.writeSentinelRecord("w", { sentinelSessionId: "s", sessionFile: null, updatedAt: 1 }, file);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).sentinels.w.sentinelSessionId, "s");
});

test("lastDecision persists and drives relation status", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-store-")); const file = join(dir, "sentinels.json");
  store.writeSentinelRecord("worker-1", { sentinelSessionId: "sentinel-1", sessionFile: null, updatedAt: 10 }, file);
  store.recordSentinelDecision("worker-1", "deny", "unrelated", file);
  assert.equal(store.readSentinelRecord("worker-1", file).lastDecision.decision, "deny");
  const attached = store.attachSentinelRelations([{ id: "sentinel-1" }], store.sentinelParentIndex(file), file);
  assert.equal(attached[0].relation.status, "denied");
  store.writeSentinelRecord("worker-1", { sentinelSessionId: "sentinel-1", sessionFile: null, updatedAt: 20 }, file);
  assert.equal(store.readSentinelRecord("worker-1", file).lastDecision.decision, "deny", "rewriting the pair keeps the last decision");
});
