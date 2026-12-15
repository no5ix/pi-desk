import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The four passes that find (and write) the file of the conversation a Send Later run prompts,
 * from the web side.
 *
 * The scenario these pins exist for: a brand-new chat is created for a Send Later prompt, pi
 * never flushes a message-less session, and the wrapper is released long before the scheduled
 * moment arrives. A resolution that answers "no file" for that conversation is the report
 * "when the timer is up, the scheduled run Failed: the conversation this prompt was scheduled
 * for no longer exists" under a chat the reader is looking at. So: a cached path is checked
 * against the disk, a live wrapper with no file is written, and only a conversation with neither
 * is gone.
 */
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { resolveTargetSessionFileWith } = await jiti.import("./target-file.ts");

function dir() {
  const d = mkdtempSync(join(tmpdir(), "pi-web-target-file-"));
  return d;
}

/** Fake of the web process's reads: a path cache, the runtime's live report, its persist. */
function makeDeps({ paths = [], live = null, persist = null }) {
  const calls = { resolve: 0, invalidate: 0, state: 0, persist: 0 };
  const deps = {
    calls,
    resolveSessionPath: async () => {
      const answer = paths[Math.min(calls.resolve, paths.length - 1)];
      calls.resolve += 1;
      return answer;
    },
    invalidateSessionListCache: () => {
      calls.invalidate += 1;
    },
    requestTargetState: async () => {
      calls.state += 1;
      if (typeof live === "function") return live();
      return live;
    },
    requestPersistFile: async () => {
      calls.persist += 1;
      if (typeof persist === "function") return persist();
      return persist;
    },
  };
  return deps;
}

test("a cached path whose file is on disk is the answer, and the runtime is never asked", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const path = join(d, "2026-12-15T12-00-00-000Z_chat.jsonl");
  writeFileSync(path, '{"type":"session"}\n');
  const deps = makeDeps({
    paths: [path],
    live: () => { throw new Error("the runtime must not be asked when the file is on disk"); },
    persist: () => { throw new Error("the runtime must not be asked when the file is on disk"); },
  });
  const found = await resolveTargetSessionFileWith(deps, "chat");
  assert.equal(found, path);
  assert.equal(deps.calls.state, 0);
  assert.equal(deps.calls.invalidate, 0);
});

test("a cached path naming a file that never existed is no file, not a ghost to open", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const ghost = join(d, "2026-12-15T04-13-14-562Z_ghost-target.jsonl");
  const deps = makeDeps({ paths: [ghost, null], live: { alive: false } });
  const found = await resolveTargetSessionFileWith(deps, "ghost-target");
  assert.equal(found, null);
  assert.equal(deps.calls.invalidate, 1, "the listing cache is retried once before the live read");
  assert.equal(deps.calls.state, 1);
  assert.equal(deps.calls.persist, 0, "a conversation with no live wrapper is never asked to write");
});

test("a live wrapper that reports a file on disk answers that file", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const path = join(d, "2026-12-15T12-00-00-000Z_live.jsonl");
  writeFileSync(path, '{"type":"session"}\n');
  const deps = makeDeps({ paths: [null, null], live: { alive: true, sessionFile: path } });
  const found = await resolveTargetSessionFileWith(deps, "live");
  assert.equal(found, path);
  assert.equal(deps.calls.persist, 0, "a wrapper that has a file is not asked to write one");
});

test("a live wrapper with no file has its file written: the Send Later from a brand-new chat", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const path = join(d, "2026-12-15T12-00-00-000Z_fresh.jsonl");
  const deps = makeDeps({
    paths: [null, null],
    live: { alive: true, sessionFile: null },
    persist: () => {
      // The runtime's `session.persistFile`: pi's SessionManager writes the header it holds.
      writeFileSync(path, '{"type":"session","id":"fresh"}\n');
      return { sessionFile: path };
    },
  });
  const found = await resolveTargetSessionFileWith(deps, "fresh");
  assert.equal(found, path);
  assert.equal(deps.calls.persist, 1);
});

test("a persist answering a path that never lands is no file", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const deps = makeDeps({
    paths: [null, null],
    live: { alive: true, sessionFile: null },
    persist: () => ({ sessionFile: join(d, "never-written.jsonl") }),
  });
  const found = await resolveTargetSessionFileWith(deps, "fresh");
  assert.equal(found, null);
});

test("a conversation with neither a file nor a live wrapper is the deleted case", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const deps = makeDeps({ paths: [null, null], live: { alive: false } });
  const found = await resolveTargetSessionFileWith(deps, "deleted");
  assert.equal(found, null);
  assert.equal(deps.calls.persist, 0);
});

test("a runtime that cannot be asked is no file, and nothing throws", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const deps = makeDeps({ paths: [null, null], live: () => null, persist: () => null });
  const found = await resolveTargetSessionFileWith(deps, "gone");
  assert.equal(found, null);
});

// The virtual session: the header-only file THIS process writes when the live wrapper's own
// process cannot (a daemon older than the app has no flush method). The point of the whole
// feature: the first message of a brand-new chat is scheduled exactly like any other Send
// Later, and the file that makes the run possible is written here, now, without the runtime.

const { probeTargetSessionFileWith, writeVirtualTargetSessionFile, virtualSessionFilePath } =
  await jiti.import("./target-file.ts");
const { readFileSync } = await import("node:fs");

function virtualAgentDir() {
  return mkdtempSync(join(tmpdir(), "pi-web-virtual-"));
}

test("a live wrapper its own process cannot flush gets a virtual session file at the path it named", async () => {
  const agentDir = virtualAgentDir();
  try {
    const ghost = join(agentDir, "sessions", "proj", "2026-12-16T00-00-00-000Z_session-ghost-1.jsonl");
    const probe = await probeTargetSessionFileWith(
      {
        resolveSessionPath: async () => null,
        invalidateSessionListCache: () => {},
        requestTargetState: async () => ({ alive: true, sessionFile: ghost, cwd: "/repo/project" }),
        requestPersistFile: async () => ({}),
        writeVirtualSessionFile: (target) => writeVirtualTargetSessionFile(target, agentDir),
      },
      "session-ghost-1",
      { cwd: "/repo/project" },
    );
    assert.equal(probe.wrapperAlive, false);
    assert.equal(probe.sessionFile, ghost);
    const header = JSON.parse(readFileSync(ghost, "utf8").trim());
    assert.equal(header.type, "session");
    assert.equal(header.id, "session-ghost-1");
    assert.equal(header.cwd, "/repo/project", "the header carries the wrapper's own resolved cwd");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a reported path outside the sessions root is refused, and pi's own encoding derives the file", async () => {
  const agentDir = virtualAgentDir();
  try {
    const probe = await probeTargetSessionFileWith(
      {
        resolveSessionPath: async () => null,
        invalidateSessionListCache: () => {},
        requestTargetState: async () => ({ alive: true, sessionFile: join(tmpdir(), "pi-web-outside-sessions-root.jsonl"), cwd: "" }),
        requestPersistFile: async () => null,
        writeVirtualSessionFile: (target) => writeVirtualTargetSessionFile(target, agentDir),
      },
      "session-derive-1",
      { cwd: "/repo/project" },
    );
    assert.ok(probe.sessionFile);
    assert.ok(probe.sessionFile.startsWith(join(agentDir, "sessions", "--repo-project--") + "/"), probe.sessionFile);
    assert.ok(probe.sessionFile.endsWith("_session-derive-1.jsonl"));
    assert.equal(existsSync(join(tmpdir(), "pi-web-outside-sessions-root.jsonl")), false, "the outside-root path is never written");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a session id pi's own grammar refuses never gets a virtual file, and the answer stays alive-unsaved", async () => {
  const agentDir = virtualAgentDir();
  try {
    const probe = await probeTargetSessionFileWith(
      {
        resolveSessionPath: async () => null,
        invalidateSessionListCache: () => {},
        requestTargetState: async () => ({ alive: true, sessionFile: null, cwd: "/repo" }),
        requestPersistFile: async () => ({}),
        writeVirtualSessionFile: (target) => writeVirtualTargetSessionFile(target, agentDir),
      },
      "../evil",
      { cwd: "/repo/project" },
    );
    assert.equal(probe.sessionFile, null);
    assert.equal(probe.wrapperAlive, true);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a runtime that answers nothing writes no virtual file", async () => {
  const agentDir = virtualAgentDir();
  try {
    let askedToWrite = 0;
    const probe = await probeTargetSessionFileWith(
      {
        resolveSessionPath: async () => null,
        invalidateSessionListCache: () => {},
        requestTargetState: async () => null,
        requestPersistFile: async () => ({}),
        writeVirtualSessionFile: (target) => {
          askedToWrite += 1;
          return writeVirtualTargetSessionFile(target, agentDir);
        },
      },
      "session-unknown-1",
      { cwd: "/repo/project" },
    );
    assert.equal(probe.unlearnable, true);
    assert.equal(askedToWrite, 0, "a conversation whose liveness nobody confirmed never gains a file");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("virtualSessionFilePath encodes cwd the way the installed pi names session directories", () => {
  const file = virtualSessionFilePath(
    "01a27a56-7aa9-7779-9656-560ebd91325d",
    "/Users/lynx/Documents/github/auto-toc",
    "/tmp/agent",
    new Date("2026-12-15T15:33:37.577Z"),
  );
  assert.equal(
    file,
    "/tmp/agent/sessions/--Users-lynx-Documents-github-auto-toc--/2026-12-15T15-33-37-577Z_01a27a56-7aa9-7779-9656-560ebd91325d.jsonl",
  );
  assert.equal(virtualSessionFilePath("ok-id", "relative/path", "/tmp/agent"), null, "cwd must be absolute");
});
