// One evaluator session per worker session, for the worker's whole life.
//
// The live wrapper lives on `globalThis`, and that cache alone decided the pairing — the report
// "every time the worker session blocks, there is a new evaluator session". The wrapper is released
// with the worker (the ten-minute idle timeout, the memory valve, a page's release on switch) and the
// runtime process restarts, and a worker that blocks afterwards met an empty map: a fresh evaluator
// session with a fresh random id, and a fresh `Evaluator · blocked` row in the sidebar.
//
// The durable record in `<agentDir>/pi-web/supervisor-evaluators.json` is what makes the rule outlive
// the process, the same shape as `lib/allowed-roots.ts`. These tests run it against a file in a
// temp folder; `lib/supervisor-evaluator-store.test.mjs` pins the call shape inside `rpc-manager.ts`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Loaded through jiti so the module's own imports resolve the way the app resolves them.
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./supervisor-evaluator-store.ts");
}

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-evaluator-records-"));
  return { dir, file: join(dir, "supervisor-evaluators.json") };
}

test("a worker's evaluator is recorded and read back, one record per worker", async () => {
  const { file } = tempFile();
  const store = await loadSubject();
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "eval-a", updatedAt: 1000 }, file);
  store.writeSupervisorEvaluatorRecord("worker-b", { evaluatorSessionId: "eval-b", sessionFile: "/s/b.jsonl", updatedAt: 2000 }, file);

  assert.deepEqual(store.readSupervisorEvaluatorRecord("worker-a", file), {
    workerSessionId: "worker-a",
    evaluatorSessionId: "eval-a",
    sessionFile: null,
    // The policy ledger rides every record: a fresh pair has had no policy introduced yet.
    sharedPolicyInitialized: false,
    initializedPolicies: [],
    updatedAt: 1000,
  });
  assert.equal(store.readSupervisorEvaluatorRecord("worker-b", file)?.sessionFile, "/s/b.jsonl");
  assert.equal(store.readSupervisorEvaluatorRecord("worker-c", file), undefined);

  // A second escalation of the same worker updates its own row and no one else's.
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "eval-a", sessionFile: "/s/a.jsonl", updatedAt: 3000 }, file);
  const records = store.readSupervisorEvaluatorRecords(file);
  assert.equal(records.size, 2, "the pair for a worker is one entry, not one per block");
  assert.equal(records.get("worker-a")?.sessionFile, "/s/a.jsonl");
  assert.equal(records.get("worker-b")?.updatedAt, 2000);
});

test("a missing, empty, corrupt, or id-less record reads as no record", async () => {
  const { dir, file } = tempFile();
  const store = await loadSubject();
  assert.equal(store.readSupervisorEvaluatorRecord("worker-a", join(dir, "nope.json")), undefined);

  writeFileSync(file, "");
  assert.equal(store.readSupervisorEvaluatorRecords(file).size, 0);

  writeFileSync(file, "{ this is not json");
  assert.equal(store.readSupervisorEvaluatorRecords(file).size, 0);

  writeFileSync(file, JSON.stringify({ version: 1, evaluators: { "worker-a": { sessionFile: "/s/a.jsonl", updatedAt: 1 }, "worker-b": "nope" } }));
  assert.equal(store.readSupervisorEvaluatorRecords(file).size, 0, "a record with no session id names nothing");

  assert.equal(store.readSupervisorEvaluatorRecord("", file), undefined);
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "  ", updatedAt: 1 }, file);
  assert.equal(existsSync(file), true);
  assert.equal(store.readSupervisorEvaluatorRecords(file).size, 0, "an empty evaluator id is never recorded");
});

test("the record file is bounded, evicting the worker that escalated longest ago", async () => {
  const { file } = tempFile();
  const store = await loadSubject();
  const max = store.MAX_SUPERVISOR_EVALUATOR_RECORDS;
  for (let i = 0; i < max + 25; i += 1) {
    store.writeSupervisorEvaluatorRecord(`worker-${String(i)}`, { evaluatorSessionId: `eval-${String(i)}`, updatedAt: i }, file);
  }
  const records = store.readSupervisorEvaluatorRecords(file);
  assert.equal(records.size, max, "a worker list that grows forever is an unbounded file");
  assert.equal(store.readSupervisorEvaluatorRecord("worker-0", file), undefined, "the oldest pair goes first");
  assert.ok(store.readSupervisorEvaluatorRecord(`worker-${String(max + 24)}`, file), "the newest pair stays");
});

test("the worker's evaluator file is found by its id, then by the recorded path, and never invented", async () => {
  const { dir } = tempFile();
  const store = await loadSubject();
  const onDisk = join(dir, "eval-a.jsonl");
  writeFileSync(onDisk, "{\"type\":\"session\"}\n");
  const gone = join(dir, "gone.jsonl");

  assert.equal(await store.resolveSupervisorEvaluatorFile(undefined, { exists: existsSync, resolveById: () => null }), null);

  // The scanner's answer wins: pi names the file, and a moved folder is its business, not ours.
  assert.equal(await store.resolveSupervisorEvaluatorFile(
    { workerSessionId: "w", evaluatorSessionId: "eval-a", sessionFile: gone, updatedAt: 1 },
    { exists: existsSync, resolveById: (id) => (id === "eval-a" ? onDisk : null) },
  ), onDisk);

  // A scanner that does not know the layout falls back to the recorded path.
  assert.equal(await store.resolveSupervisorEvaluatorFile(
    { workerSessionId: "w", evaluatorSessionId: "eval-a", sessionFile: onDisk, updatedAt: 1 },
    { exists: () => true, resolveById: () => null },
  ), onDisk);

  // The reader deleted the evaluator's session: the record is stale, and the worker gets its own new one.
  assert.equal(await store.resolveSupervisorEvaluatorFile(
    { workerSessionId: "w", evaluatorSessionId: "eval-a", sessionFile: gone, updatedAt: 1 },
    { exists: existsSync, resolveById: () => null },
  ), null);

  // A path the scanner returns that is no longer on disk is not a transcript either.
  assert.equal(await store.resolveSupervisorEvaluatorFile(
    { workerSessionId: "w", evaluatorSessionId: "eval-a", sessionFile: null, updatedAt: 1 },
    { exists: () => false, resolveById: () => gone },
  ), null);

  // Asynchronous resolvers (the real session scanner) are awaited, not treated as a string.
  assert.equal(await store.resolveSupervisorEvaluatorFile(
    { workerSessionId: "w", evaluatorSessionId: "eval-a", sessionFile: null, updatedAt: 1 },
    { exists: existsSync, resolveById: async () => onDisk },
  ), onDisk);
});

test("deleting a worker forgets its pair and returns the evaluator to take with it", async () => {
  const { file } = tempFile();
  const store = await loadSubject();
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "eval-a", sessionFile: "/s/a.jsonl", updatedAt: 1 }, file);
  store.writeSupervisorEvaluatorRecord("worker-b", { evaluatorSessionId: "eval-b", sessionFile: "/s/b.jsonl", updatedAt: 2 }, file);

  const removed = store.deleteSupervisorEvaluatorRecords(["worker-a", "worker-a", "worker-unknown"], file);
  assert.deepEqual(removed.map((r) => r.evaluatorSessionId), ["eval-a"]);
  assert.equal(store.readSupervisorEvaluatorRecord("worker-a", file), undefined);
  assert.equal(store.readSupervisorEvaluatorRecord("worker-b", file)?.evaluatorSessionId, "eval-b");
  assert.deepEqual(store.deleteSupervisorEvaluatorRecords([], file), []);
  assert.deepEqual(store.deleteSupervisorEvaluatorRecords(["worker-a"], file), []);
});

test("the evaluator's path is filled in without touching its id, and only when it changes", async () => {
  const { file } = tempFile();
  const store = await loadSubject();
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "eval-a", updatedAt: 5 }, file);
  store.rememberSupervisorEvaluatorSessionFile("worker-a", "/s/a.jsonl", file);
  assert.deepEqual(store.readSupervisorEvaluatorRecord("worker-a", file), {
    workerSessionId: "worker-a", evaluatorSessionId: "eval-a", sessionFile: "/s/a.jsonl",
    sharedPolicyInitialized: false, initializedPolicies: [], updatedAt: 5,
  });

  const before = readFileSync(file, "utf8");
  store.rememberSupervisorEvaluatorSessionFile("worker-a", "/s/a.jsonl", file);
  assert.equal(readFileSync(file, "utf8"), before, "a path that did not change costs no write");

  // A record with no pair is not created by a path report.
  store.rememberSupervisorEvaluatorSessionFile("worker-none", "/s/x.jsonl", file);
  assert.equal(store.readSupervisorEvaluatorRecord("worker-none", file), undefined);
});

test("the record file is written privately and atomically", async () => {
  const { file } = tempFile();
  const store = await loadSubject();
  store.writeSupervisorEvaluatorRecord("worker-a", { evaluatorSessionId: "eval-a", updatedAt: 1 }, file);
  assert.match(readFileSync(file, "utf8"), /"version": 1/);
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600, "session ids and paths in the user's state dir are 0600");
  }
});

test("rpc-manager reopens the recorded evaluator and creates a session only when there is none", () => {
  const source = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").split("\n");
  const start = source.findIndex((line) => line.startsWith("async function runSupervisorEvaluator("));
  const release = source.findIndex((line) => line.startsWith("function releaseSupervisorEvaluator("));
  assert.ok(start >= 0 && release > start, "the evaluator's start and release live beside each other");
  const body = source.slice(start, release).join("\n");

  assert.ok(/readSupervisorEvaluatorRecord\(workerSessionId\)/.test(body),
    "the worker's evaluator is asked of the durable record, not only of this process's map");
  assert.ok(/resolveSupervisorEvaluatorFile\(record,/.test(body),
    "the recorded evaluator's transcript is resolved before a session is started");
  assert.ok(/startRpcSession\(record!\.evaluatorSessionId, reopenFile/.test(body),
    "a worker with a recorded evaluator reopens that session by id and file");
  assert.ok(/__supervisor_evaluator__\$\{randomUUID\(\)\}/.test(body) && /:\s*startRpcSession\(`__supervisor_evaluator__/.test(body),
    "a worker with no recorded evaluator is the only case that mints a new session id");
  assert.ok(/writeSupervisorEvaluatorRecord\(workerSessionId,/.test(body),
    "the pair is written when the evaluator is taken, so the next escalation reuses it");
  assert.ok(/if \(!reopenFile\) \{/.test(body),
    "the row is titled once, at its birth — the same row is the worker's one evaluator");
  assert.ok(!/deleteSupervisorEvaluatorRecords/.test(body),
    "releasing the worker's wrapper never forgets the pair; only deleting the worker does");
});
