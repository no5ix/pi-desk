import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  extractSystemPromptFromEntries,
  readEffectiveSystemPromptSnapshot,
  readEffectiveSystemPromptSnapshotReference,
  readEffectiveSystemPromptSnapshotByReference,
  writeEffectiveSystemPromptSnapshot,
} = await jiti.import("./effective-system-prompt.ts");

test("effective system prompt snapshots survive wrapper release and validate their content", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-effective-prompt-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const prompt = "shared instructions\n\n<project_context>Project A</project_context>";
    writeEffectiveSystemPromptSnapshot("worker-session", prompt, "/project-a");
    assert.equal(readEffectiveSystemPromptSnapshot("worker-session"), prompt);

    const snapshotId = readEffectiveSystemPromptSnapshotReference("worker-session");
    assert.match(snapshotId, /^[a-f0-9]{64}$/);
    const snapshotPath = join(process.env.PI_CODING_AGENT_DIR, "pi-desk", "effective-system-prompts", "versions", snapshotId + ".json");
    const stored = JSON.parse(readFileSync(snapshotPath, "utf8"));
    stored.systemPrompt = "tampered";
    writeFileSync(snapshotPath, JSON.stringify(stored));
    assert.equal(readEffectiveSystemPromptSnapshot("worker-session"), null);
    writeEffectiveSystemPromptSnapshot("worker-session", prompt, "/project-a");
    assert.equal(readEffectiveSystemPromptSnapshot("worker-session"), prompt, "a later capture repairs a corrupted immutable version");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("system prompt recovery uses the SDK's section-aware transcript ordering", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "system",
        content: "shared tools\nshared rules",
        sections: { project_context: "<project_context>Project B instructions</project_context>" },
        timestamp: 1,
      },
    },
    { type: "message", message: { role: "user", content: "task", timestamp: 2 } },
  ];
  const messages = entries.map((entry) => entry.message);
  const recovered = extractSystemPromptFromEntries(entries);
  assert.equal(recovered, getCurrentSystemPrompt(messages));
  assert.match(recovered, /shared tools/);
  assert.match(recovered, /Project B instructions/);
  assert.doesNotMatch(recovered, /Project A instructions/);
  assert.equal(extractSystemPromptFromEntries([{ type: "message", message: { role: "user", content: "task" } }]), null);
});


test("malformed historical entries do not prevent prompt recovery from failing safely", () => {
  assert.doesNotThrow(() => extractSystemPromptFromEntries(null));
  assert.equal(extractSystemPromptFromEntries(null), null);
  assert.equal(extractSystemPromptFromEntries([{ type: "message", message: null }]), null);
});

test("an immutable branch-pinned snapshot does not advance the session's latest prompt", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-effective-prompt-pin-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    writeEffectiveSystemPromptSnapshot("worker-session", "latest parent prompt", "/project-a");
    const latestId = readEffectiveSystemPromptSnapshotReference("worker-session");
    const branchPrompt = "prompt from selected historical branch";
    const pinnedId = writeEffectiveSystemPromptSnapshot(
      "worker-session",
      branchPrompt,
      "/project-a",
      { advanceLatest: false },
    );
    assert.notEqual(pinnedId, latestId);
    assert.equal(readEffectiveSystemPromptSnapshotByReference("worker-session", pinnedId), branchPrompt);
    assert.equal(readEffectiveSystemPromptSnapshotReference("worker-session"), latestId);
    assert.equal(readEffectiveSystemPromptSnapshot("worker-session"), "latest parent prompt");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
