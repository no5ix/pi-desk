// The evaluator row folds under the worker it judges (the sidebar's tree).
//
// The durable record in `<agentDir>/pi-desk/supervisor-evaluators.json` pairs a worker with **its**
// evaluator, written when the pair is taken. The evaluator rows created before that record existed
// have no record, and the one-record-per-worker file can never express the many evaluators those
// workers grew — so those rows arrived with no relation and painted a top-level row beside their
// worker ("the evaluator sessions are displayed on the same level as their worker session").
//
// Legacy persistent evaluators are paired from their first brief; one-shot forks carry a
// hidden relation marker at the end of the inherited branch. These tests pin both bounded lookup
// paths, the short negative memo, and the guards that keep a real conversation named "Evaluator …"
// as a row of its own.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./supervisor-evaluator-store.ts");
}

const CURRENT_BRIEF = [
  "You are an independent, read-only evaluator for a Pi worker session.",
  "Worker session ID: 01a29a4e-a9b6-7626-8a14-3b5e5516a179",
  "Worker session JSONL file: /Users/x/.pi/agent/sessions/--p--/2026-12-20T00-00-00-000Z_01a29a4e-a9b6-7626-8a14-3b5e5516a179.jsonl",
  "Project working directory: /Users/x/p",
  "Escalation trigger: {\"kind\":\"background_task\"}",
].join("\n");

// The older brief carries a second paragraph that pushes the worker id past the 200-char list
// preview (the sidebar's `sessionListFirstMessage`), so the file head answers for those rows.
const OLDER_BRIEF = [
  "You are an independent, read-only evaluator for a Pi worker session.",
  "This session is the worker's own evaluator and may already hold earlier inspections of it: that history is context, not evidence. Judge the worker's transcript as it is now and answer on the trigger in front of you alone — a verdict you gave earlier does not carry over.",
  "Worker session ID: 01a26658-0215-74ae-b5d6-bb2e908ea599",
  "Worker session JSONL file: /Users/x/.pi/agent/sessions/--p--/2026-12-11T18-22-53-461Z_01a26658-0215-74ae-b5d6-bb2e908ea599.jsonl",
].join("\n");

test("the current brief names the worker inside the list preview: no file read", async () => {
  const store = await loadSubject();
  const memo = new Map();
  const readHead = () => { throw new Error("the preview is enough; the file must not be read"); };
  const derived = store.deriveEvaluatorParents(
    [{ id: "eval-a", name: "Evaluator · background task", firstMessage: CURRENT_BRIEF, path: "/never.jsonl" }],
    new Map(),
    { readHead, memo },
  );
  assert.deepEqual([...derived], [["eval-a", "01a29a4e-a9b6-7626-8a14-3b5e5516a179"]]);
});

test("the older brief is cut by the preview, so the file head answers", async () => {
  const store = await loadSubject();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-eval-derive-"));
  const file = join(dir, "eval.jsonl");
  // A real JSONL head: the brief as an escaped JSON string inside the first user message entry.
  writeFileSync(file, [
    JSON.stringify({ type: "session", version: 3, id: "eval-a", timestamp: "2026-12-11T18:22:53.461Z", cwd: "/Users/x/p" }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: OLDER_BRIEF }] } }),
  ].join("\n") + "\n" + "x".repeat(300 * 1024));

  const preview = OLDER_BRIEF.slice(0, 200) + "…";
  const memo = new Map();
  const derived = store.deriveEvaluatorParents(
    [{ id: "eval-a", name: "Evaluator · blocked", firstMessage: preview, path: file }],
    new Map(),
    { readHead: (p) => store.readFileHeadSync(p), memo },
  );
  assert.deepEqual([...derived], [["eval-a", "01a26658-0215-74ae-b5d6-bb2e908ea599"]]);

  // Memoised: a second poll derives from the memo with a reader that must not be called.
  const again = store.deriveEvaluatorParents(
    [{ id: "eval-a", name: "Evaluator · blocked", firstMessage: preview, path: file }],
    new Map(),
    { readHead: () => { throw new Error("the memo answers; the file is read at most once"); }, memo },
  );
  assert.deepEqual([...again], [["eval-a", "01a26658-0215-74ae-b5d6-bb2e908ea599"]]);
});

test("a head read past the bound is bounded: the brief sits inside the window", async () => {
  const store = await loadSubject();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-eval-derive-"));
  const file = join(dir, "eval.jsonl");
  // A megabyte of trailing transcript after the first entry — the head read must not need it.
  writeFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: OLDER_BRIEF }] } }) + "\n" + "x".repeat(2 * 1024 * 1024));
  const memo = new Map();
  const derived = store.deriveEvaluatorParents(
    [{ id: "eval-a", name: "Evaluator · stalled", firstMessage: "", path: file }],
    new Map(),
    { readHead: (p) => store.readFileHeadSync(p), memo },
  );
  assert.equal(derived.get("eval-a"), "01a26658-0215-74ae-b5d6-bb2e908ea599");
});

test("live evaluator relations supplement known parents without overriding them", async () => {
  const store = await loadSubject();
  const known = new Map([["recorded", "worker-record"]]);
  const parents = store.collectLiveEvaluatorParents([
    { id: "live", relation: { kind: "evaluator", parentSessionId: "worker-live" } },
    { id: "recorded", relation: { kind: "evaluator", parentSessionId: "worker-other" } },
    { id: "subagent", relation: { kind: "subagent", parentSessionId: "worker-subagent" } },
    { id: "invalid", relation: { kind: "evaluator", parentSessionId: "" } },
  ], known);
  assert.equal(parents.get("live"), "worker-live");
  assert.equal(parents.get("recorded"), "worker-record");
  assert.equal(parents.has("subagent"), false);
  assert.equal(parents.has("invalid"), false);
  const attached = store.attachSupervisorEvaluatorRelations(
    [{ id: "live", relation: { kind: "fork", originSessionId: "worker-live" } }],
    parents,
  );
  assert.deepEqual(attached[0].relation, { kind: "evaluator", parentSessionId: "worker-live" });
});

test("only evaluator rows are considered; stronger relations and known parents are preserved", async () => {
  const store = await loadSubject();
  const memo = new Map();
  const readHead = () => { throw new Error("filtered rows must cost no file read"); };
  const sessions = [
    { id: "plain", name: "Integrate Media Dow", firstMessage: CURRENT_BRIEF, path: "/p.jsonl" },
    { id: "forked", name: "Evaluator · blocked", relation: { kind: "subagent", parentSessionId: "worker-f" }, firstMessage: CURRENT_BRIEF, path: "/f.jsonl" },
    { id: "recorded", name: "Evaluator · blocked", firstMessage: CURRENT_BRIEF, path: "/r.jsonl" },
  ];
  const derived = store.deriveEvaluatorParents(sessions, new Map([["recorded", "worker-r"]]), { readHead, memo });
  assert.equal(derived.size, 0, "plain row, stronger subagent relation and record-paired row are all left alone");
});

test("a real conversation named \"Evaluator …\" with no coordinator brief stays a row of its own", async () => {
  const store = await loadSubject();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-eval-derive-"));
  const file = join(dir, "user.jsonl");
  writeFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "in this worker session (http://127.0.0.1:30141/?session=01a280bd-15cd), its evaluator made a BLOCKED decision" }] } }) + "\n");
  const memo = new Map();
  const derived = store.deriveEvaluatorParents(
    [{ id: "user-1", name: "Evaluator BLOCKED Prompt Forwarding Verified Not Bug", firstMessage: "in this worker session (http://127.0.0.1:30141/?session=01a280bd-15cd), its evaluator made a BLOCKED decision", path: file }],
    new Map(),
    { readHead: (p) => store.readFileHeadSync(p), memo },
  );
  assert.equal(derived.size, 0, "a quote of a worker URL is not a coordinator brief");
  assert.equal(memo.get("user-1").workerId, null, "the miss is memoised briefly before a later file update can be observed");
});

test("a brief that names the session itself is no pairing", async () => {
  const store = await loadSubject();
  const self = "01a29a4e-a9b6-7626-8a14-3b5e5516a179";
  const memo = new Map();
  const derived = store.deriveEvaluatorParents(
    [{ id: self, name: "Evaluator · blocked", firstMessage: CURRENT_BRIEF, path: "/x.jsonl" }],
    new Map(),
    { readHead: () => { throw new Error("the preview already answers"); }, memo },
  );
  assert.equal(derived.size, 0);
  assert.equal(memo.get(self).workerId, null);
});

test("parseEvaluatorBriefWorkerId needs both markers and refuses prose without them", async () => {
  const store = await loadSubject();
  assert.equal(store.parseEvaluatorBriefWorkerId(CURRENT_BRIEF), "01a29a4e-a9b6-7626-8a14-3b5e5516a179");
  assert.equal(store.parseEvaluatorBriefWorkerId(OLDER_BRIEF), "01a26658-0215-74ae-b5d6-bb2e908ea599");
  // The oldest brief format opens "You are a temporary, independent, read-only evaluator …".
  assert.equal(store.parseEvaluatorBriefWorkerId("You are a temporary, independent, read-only evaluator for a Pi worker session.\nWorker session ID: 01a260f9-f090-70ff-8ce4-0896d3bf6272"), "01a260f9-f090-70ff-8ce4-0896d3bf6272");
  assert.equal(store.parseEvaluatorBriefWorkerId("Worker session ID: 01a26658-0215-74ae-b5d6-bb2e908ea599"), null, "the id line alone is not a brief");
  assert.equal(store.parseEvaluatorBriefWorkerId("You are an independent, read-only evaluator for a Pi worker session."), null, "the intro alone names no worker");
  assert.equal(store.parseEvaluatorBriefWorkerId(""), null);
});

test("the derived parents fold the evaluator row under its worker in the attach + tree path", async () => {
  const store = await loadSubject();
  const { buildSessionTree } = await createJitiImport("./sidebar-session-nodes.ts");
  const parents = new Map([["eval-a", "worker-a"]]);
  const rows = [
    { id: "worker-a", name: "Map Rapto app architecture", firstMessage: "map the app", modified: "2026-12-20T00:00:00.000Z" },
    { id: "eval-a", name: "Evaluator · stalled", relation: { kind: "fork", originSessionId: "worker-a" }, firstMessage: OLDER_BRIEF, modified: "2026-12-20T01:00:00.000Z" },
  ];
  const attached = store.attachSupervisorEvaluatorRelations(rows, parents);
  assert.deepEqual(attached.find((r) => r.id === "eval-a").relation, { kind: "evaluator", parentSessionId: "worker-a" });
  const tree = buildSessionTree(attached);
  assert.equal(tree.length, 1, "the judge is not a top-level row");
  assert.deepEqual(tree[0].children.map((c) => c.session.id), ["eval-a"], "the judge sits under the worker it judges");
});

async function createJitiImport(specifier) {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import(specifier);
}


test("one-shot evaluator forks resolve their parent from a bounded tail marker", async () => {
  const store = await loadSubject();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-eval-tail-"));
  const file = join(dir, "eval.jsonl");
  const workerId = "01a29a4e-a9b6-7626-8a14-3b5e5516a179";
  const marker = {
    type: "custom",
    customType: "pi-web:evaluator",
    data: { version: 1, parentSessionId: workerId, createdAt: new Date().toISOString() },
  };
  writeFileSync(file, "x".repeat(128 * 1024) + "\n" + JSON.stringify(marker) + "\n");
  const memo = new Map();
  const derived = store.deriveEvaluatorParents(
    [{ id: "eval-tail", name: "Evaluator · stalled", firstMessage: "the inherited worker prompt", path: file }],
    new Map(),
    {
      readHead: () => { throw new Error("new forks must not need a transcript head read"); },
      readTail: (path) => store.readFileTailSync(path),
      memo,
    },
  );
  assert.deepEqual([...derived], [["eval-tail", workerId]]);
  assert.equal(memo.get("eval-tail").workerId, workerId);
});


test("a negative parent lookup expires so a marker appended later can repair the family", async () => {
  const store = await loadSubject();
  const workerId = "01a29a4e-a9b6-7626-8a14-3b5e5516a179";
  const memo = new Map([["eval-late", { workerId: null, checkedAt: Date.now() - 10_000 }]]);
  const marker = JSON.stringify({
    type: "custom",
    customType: "pi-web:evaluator",
    data: { version: 1, parentSessionId: workerId },
  });
  const derived = store.deriveEvaluatorParents(
    [{ id: "eval-late", name: "Evaluator · blocked", firstMessage: "worker's inherited prompt", path: "/late.jsonl" }],
    new Map(),
    {
      readHead: () => { throw new Error("the tail marker is sufficient"); },
      readTail: () => marker,
      memo,
    },
  );
  assert.deepEqual([...derived], [["eval-late", workerId]]);
});


test("an unnamed summary child row still folds under its worker from the tail marker", async () => {
  const store = await loadSubject();
  const workerId = "01a29a4e-a9b6-7626-8a14-3b5e5516a179";
  const marker = JSON.stringify({
    type: "custom",
    customType: "pi-web:evaluator",
    data: { version: 1, parentSessionId: workerId },
  });
  const derived = store.deriveEvaluatorParents(
    [{
      id: "eval-summary",
      parentSessionId: workerId,
      relation: { kind: "fork", originSessionId: workerId },
      firstMessage: "",
      path: "/summary-evaluator.jsonl",
    }],
    new Map(),
    {
      readHead: () => { throw new Error("summary rows use the marker tail, not a transcript head"); },
      readTail: () => marker,
      memo: new Map(),
    },
  );
  assert.deepEqual([...derived], [["eval-summary", workerId]]);
});
