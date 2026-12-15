import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

/**
 * POST /api/scheduled-tasks writes the conversation a targeted task schedules into **before**
 * the task is stored.
 *
 * The bug this pins: open a brand-new session, send its first message with Send Later, and when
 * the timer is up the run reads `Failed — The conversation this prompt was scheduled for no
 * longer exists (<id>)` while the chat sits untouched. pi writes a message-less chat's file
 * only with the first message, and the wrapper holding it is released long before the moment
 * arrives, so at fire time neither a file nor a wrapper answers. The task must therefore be
 * created over a conversation that **exists on disk** — flushed at creation by the live wrapper
 * while it still exists — and a conversation that can neither be found nor written is refused
 * at the gesture, not in a run record hours later.
 */
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-sched-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { listTasks, mutateTasks } = await jiti.import("@/lib/scheduled-tasks/store.ts");
const { setRuntimeRequestHandlerForTests } = await jiti.import("@/lib/runtime-client.ts");

test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

test.beforeEach(() => {
  mutateTasks(() => ({ tasks: [], result: null }));
});

function taskInput(extra = {}) {
  return {
    name: `Send later · test · ${Math.random().toString(36).slice(2)}`,
    prompt: "don't modify anything, just say hi to me",
    cwd: agentDir,
    schedule: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() },
    toolPreset: "read-only",
    maxDurationMin: 1440,
    enabled: true,
    ...extra,
  };
}

async function post(body) {
  const response = await POST(new NextRequest("http://localhost/api/scheduled-tasks", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Sec-Fetch-Site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}


function uniqueTarget() {
  // A fresh id per test: the web path cache and the shared sessions scan see every file the
  // suite writes, so a reused id would let a previous test's flushed chat answer the next one.
  const id = crypto.randomUUID();
  mkdirSync(join(agentDir, "sessions", "proj"), { recursive: true });
  return { id, file: join(agentDir, "sessions", "proj", `2026-12-15T12-36-00-000Z_${id}.jsonl`) };
}

test("a Send Later from a brand-new chat flushes the conversation's file at creation", async () => {
  const { id: targetId, file: sessionFile } = uniqueTarget();
  const asked = [];
  setRuntimeRequestHandlerForTests(async (method, params) => {
    asked.push(method);
    if (method === "session.exists") {
      assert.equal(params.sessionId, targetId);
      // The fresh chat: live in the runtime, and pi has never written its file.
      return { alive: true, sessionFile: null };
    }
    if (method === "session.persistFile") {
      assert.equal(params.sessionId, targetId);
      writeFileSync(sessionFile, `{"type":"session","version":3,"id":"${targetId}","timestamp":"2026-12-15T12:36:00.000Z","cwd":"${agentDir}"}\n`, { encoding: "utf8", flag: "wx" });
      return { sessionFile };
    }
    throw new Error(`the creation flush asks for nothing else, got ${String(method)}`);
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.task.targetSessionId, targetId);
    assert.ok(existsSync(sessionFile), "the conversation exists on disk the moment the task exists");
    assert.deepEqual(asked, ["session.exists", "session.persistFile"]);
    assert.equal(listTasks().filter((task) => task.targetSessionId === targetId).length, 1);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a target with neither a file nor a live wrapper is refused, and no task is stored", async () => {
  const { id: targetId } = uniqueTarget();
  const asked = [];
  setRuntimeRequestHandlerForTests(async (method) => {
    asked.push(method);
    if (method === "session.exists") return { alive: false };
    throw new Error(`a conversation nobody holds is never asked to write, got ${String(method)}`);
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 400);
    assert.match(String(body.error), /The conversation this prompt was scheduled for no longer exists/);
    assert.ok(String(body.error).includes(targetId), "the sentence names the conversation it refused");
    assert.ok(asked.includes("session.exists"));
    assert.equal(listTasks().length, 0, "the doomed task is never written to the store");
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a task without a target (the Scheduled page) is created without touching the runtime seam", async () => {
  setRuntimeRequestHandlerForTests(async (method) => {
    throw new Error(`an untargeted task resolves no conversation, got ${String(method)}`);
  });
  try {
    const { status, body } = await post(taskInput());
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.task.targetSessionId, undefined);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a target whose file is already on disk is scheduled with no runtime round trip", async () => {
  const { id: targetId, file: sessionFile } = uniqueTarget();
  writeFileSync(sessionFile, `{"type":"session","version":3,"id":"${targetId}","timestamp":"2026-12-15T12:00:00.000Z","cwd":"${agentDir}"}\n{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"hi"}}\n`);
  setRuntimeRequestHandlerForTests(async (method) => {
    throw new Error(`the path scan answers this one, got ${String(method)}`);
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.task.targetSessionId, targetId);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

// The stale-runtime and dead-connection answers. The running Pi runtime is the user's daemon
// and can be an older build than this app (no flush method), and the web process can be unable
// to reach it at all. Both left the gate answering a chat that is on screen with "The
// conversation this prompt was scheduled for no longer exists (01a27aa9…)" — the report.

// The stale-runtime case, the one the report is about: the user's runtime daemon is an older
// build than the app and answers session.persistFile with nothing. The gesture must SUCCEED —
// this web process writes the virtual session itself: the same header-only JSONL the wrapper's
// first flush prints, under pi's own encoding of the task's cwd, so the task is stored, the
// sidebar shows the conversation, and the timer delivers into it.

test("a live wrapper the running runtime cannot flush gets a virtual session file and is scheduled", async () => {
  const { id: targetId } = uniqueTarget();
  const asked = [];
  setRuntimeRequestHandlerForTests(async (method) => {
    asked.push(method);
    if (method === "session.exists") return { alive: true, sessionFile: null, cwd: agentDir };
    if (method === "session.persistFile") return {}; // An older runtime answers the flush with nothing.
    throw new Error(`the creation flush asks for nothing else, got ${String(method)}`);
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.task.targetSessionId, targetId);
    const safePath = "--" + agentDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
    const sessionsProjectDir = join(agentDir, "sessions", safePath);
    const files = existsSync(sessionsProjectDir)
      ? readdirSync(sessionsProjectDir).filter((name) => name.endsWith("_" + targetId + ".jsonl"))
      : [];
    assert.equal(files.length, 1, "exactly one virtual session file carries the conversation");
    const header = JSON.parse(readFileSync(join(sessionsProjectDir, files[0]), "utf8").trim());
    assert.equal(header.type, "session");
    assert.equal(header.id, targetId);
    assert.equal(listTasks().filter((task) => task.targetSessionId === targetId).length, 1);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a live wrapper that cannot be given a file at all is refused as unsaved, not as gone", async () => {
  // An id pi's own grammar refuses is a conversation no writer can place a file for; the
  // refusal says what is true (it is new and unsaved) and names the repair.
  const targetId = "..----evil";
  setRuntimeRequestHandlerForTests(async (method) => {
    if (method === "session.exists") return { alive: true, sessionFile: null, cwd: agentDir };
    if (method === "session.persistFile") return {};
    throw new Error("got " + String(method));
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 400);
    const message = String(body.error);
    assert.match(message, /is new and unsaved/);
    assert.doesNotMatch(message, /no longer exists/, "the chat is on screen: the sentence must not claim it is gone");
    assert.match(message, /npm run dev:stop/, "the sentence names the repair");
    assert.equal(listTasks().length, 0, "the refused send stores no task");
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a runtime that answers nothing is refused as not-answering, not as gone", async () => {
  const { id: targetId } = uniqueTarget();
  setRuntimeRequestHandlerForTests(async () => {
    throw new Error("the runtime is not answering");
  });
  try {
    const { status, body } = await post(taskInput({ targetSessionId: targetId }));
    assert.equal(status, 400);
    const message = String(body.error);
    assert.match(message, /The Pi runtime is not answering/);
    assert.doesNotMatch(message, /no longer exists/);
    assert.equal(listTasks().length, 0);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});
