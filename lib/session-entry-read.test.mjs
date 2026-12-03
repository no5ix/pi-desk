import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// No lookup below may reach the real agent dir.
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-entry-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

// An open session's live entry is the runtime's to answer: it owns the wrappers and their
// SessionManagers. The suite installs the runtime's host in-process and lets it answer.
const runtimeHost = await (await import("../runtime/host-harness.mjs")).startRuntimeHost({ agentDir });
test.after(() => runtimeHost.stop());

const jiti = createJiti(import.meta.url);
const { readSessionEntryById, readSessionEntryContentById } = await jiti.import("./session-entry-read.ts");
const { invalidateSessionManagerCache } = await jiti.import("./session-reader.ts");

function swapRegistry(t, wrappers) {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map(Object.entries(wrappers));
  t.after(() => { globalThis.__piSessions = previous; });
}

function wrapper({ alive = true, entries = {}, sessionFile = "" }) {
  return {
    isAlive: () => alive,
    sessionFile,
    inner: { sessionManager: { getEntry: (id) => entries[id] } },
  };
}

test("an open session's entry comes from its wrapper's SessionManager, not the file (#1812)", async (t) => {
  const entry = { type: "message", id: "e1", parentId: null, message: { role: "assistant", content: [] } };
  // No file anywhere: a disk read would find no session.
  swapRegistry(t, { s1: wrapper({ entries: { e1: entry } }) });
  assert.deepEqual(await readSessionEntryById("s1", "e1"), { entry });
});

test("an entry the wrapper does not hold is read from its file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-entry-file-"));
  const sessionFile = join(dir, "session.jsonl");
  const onDisk = { type: "message", id: "e2", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "from the TUI", timestamp: 0 } };
  writeFileSync(sessionFile, [
    { type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    onDisk,
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  t.after(() => {
    invalidateSessionManagerCache(sessionFile);
    rmSync(dir, { recursive: true, force: true });
  });
  swapRegistry(t, { s1: wrapper({ sessionFile }) });

  assert.deepEqual(await readSessionEntryById("s1", "e2"), { entry: onDisk });
  assert.deepEqual(await readSessionEntryById("s1", "missing"), { entry: undefined });
});

test("a closing wrapper is not read, and an unknown session is null", async (t) => {
  swapRegistry(t, {
    s1: wrapper({ alive: false, entries: { e1: { type: "message", id: "e1" } } }),
  });
  assert.equal(await readSessionEntryById("s1", "e1"), null);
  assert.equal(await readSessionEntryById("nope", "e1"), null);
});


test("deferred live content returns only the requested block, not its whole entry", async (t) => {
  const entry = {
    type: "message",
    id: "e3",
    parentId: null,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "only this thinking block" },
        { type: "text", text: "a large sibling block".repeat(1000) },
      ],
    },
  };
  swapRegistry(t, { s3: wrapper({ entries: { e3: entry } }) });
  const result = await readSessionEntryContentById("s3", "e3", 0, "thinking");
  assert.deepEqual(result, { found: true, role: "assistant", content: "only this thinking block" });
  assert.equal(Object.hasOwn(result, "entry"), false, "the runtime response is a projection, not a full entry");
});

test("deferred tool-result content projects only the requested block", async (t) => {
  const entry = {
    type: "message",
    id: "e4",
    parentId: null,
    message: {
      role: "toolResult",
      content: [
        { type: "text", text: "requested output" },
        { type: "image", data: "base64-not-transferred", mimeType: "image/png" },
      ],
    },
  };
  swapRegistry(t, { s4: wrapper({ entries: { e4: entry } }) });
  assert.deepEqual(
    await readSessionEntryContentById("s4", "e4", 0, "tool-result-content"),
    { found: true, role: "toolResult", content: "requested output" },
  );
  assert.deepEqual(
    await readSessionEntryContentById("s4", "e4", 1, "tool-result-image"),
    { found: true, role: "toolResult", content: { data: "base64-not-transferred", mime: "image/png" } },
  );
});


test("a missing live entry falls back to the session file for deferred content", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-deferred-entry-file-"));
  const sessionFile = join(dir, "session.jsonl");
  const onDisk = {
    type: "message",
    id: "e5",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "appended by another process" }],
      timestamp: 0,
    },
  };
  writeFileSync(sessionFile, [
    { type: "session", version: 3, id: "s5", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    onDisk,
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  t.after(() => {
    invalidateSessionManagerCache(sessionFile);
    rmSync(dir, { recursive: true, force: true });
  });
  // The runtime knows this session, but its manager has not observed the other process's append.
  swapRegistry(t, { s5: wrapper({ sessionFile, entries: {} }) });
  assert.deepEqual(
    await readSessionEntryContentById("s5", "e5", 0, "thinking"),
    { found: true, role: "assistant", content: "appended by another process" },
  );
});
