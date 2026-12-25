import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { attachSentinelRelations, readSentinelRecords, writeSentinelRecord } = await createJiti(import.meta.url).import("./sentinel-store.ts");

test("persists one stable Sentinel relationship per worker and attaches hidden relations", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-sentinel-store-"));
  const file = join(directory, "sentinels.json");
  try {
    writeSentinelRecord("worker-a", { sentinelSessionId: "sentinel-a", sessionFile: "/tmp/sentinel-a.jsonl", updatedAt: 1 }, file);
    writeSentinelRecord("worker-b", { sentinelSessionId: "sentinel-b", sessionFile: null, updatedAt: 2 }, file);
    const records = readSentinelRecords(file);
    assert.equal(records.size, 2);
    const sessions = attachSentinelRelations([
      { id: "worker-a" },
      { id: "sentinel-a" },
      { id: "worker-b" },
      { id: "sentinel-b" },
    ], records);
    assert.deepEqual(sessions.find((session) => session.id === "sentinel-a")?.relation, {
      kind: "sentinel", parentSessionId: "worker-a",
    });
    assert.deepEqual(sessions.find((session) => session.id === "sentinel-b")?.relation, {
      kind: "sentinel", parentSessionId: "worker-b",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
