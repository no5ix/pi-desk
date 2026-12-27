import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPartitionedSettingsManager } from "./partitioned-settings.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "partitioned-settings-"));
  const agentDir = join(root, "agent"); mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:a", "npm:b"], extensions: ["./extensions/keep.ts"], defaultModel: "x" }));
  return { root, agentDir, cwd: root };
}

test("runtime view drops sandboxed packages before loading; writes still see full settings", () => {
  const { agentDir, cwd } = fixture();
  const manager = createPartitionedSettingsManager({ cwd, agentDir, mode: "runtime", sandboxedIds: new Set(["pkg:global:npm:a"]), autoDiscovered: [] });
  assert.deepEqual(manager.getGlobalSettings().packages, ["npm:b"]);
  assert.equal(manager.getGlobalSettings().defaultModel, "x");
  const worker = createPartitionedSettingsManager({ cwd, agentDir, mode: "worker", sandboxedIds: new Set(["pkg:global:npm:a"]), autoDiscovered: [] });
  assert.deepEqual(worker.getGlobalSettings().packages, ["npm:a"]);
});
