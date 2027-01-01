import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildSessionTree, countRunningFamilySessions, countTreeDescendants, treeContainsSession, treeHasRunningSession, treeHasSendLaterSession, treeHasUnreadSession } = await jiti.import("./sidebar-session-nodes.ts");
const {
  MAX_EXPANDED_SUBAGENT_ROWS,
  nextExpandedSubagentRows,
  parseExpandedSubagentRows,
} = await jiti.import("./sidebar-subagent-expansion.ts");

function session(id, modified, extra = {}) {
  return { id, path: `/s/${id}.jsonl`, cwd: "/p", created: modified, modified, messageCount: 1, firstMessage: id, ...extra };
}

const subagent = (parentSessionId) => ({
  parentSessionId,
  relation: { kind: "subagent", parentSessionId, profile: "general", description: "", status: "completed" },
});
const run = (parentSessionId, status) => ({
  parentSessionId,
  relation: { kind: "subagent", parentSessionId, profile: "general", description: "", status },
});
const sideChat = (parentSessionId) => ({
  parentSessionId,
  relation: { kind: "side", parentSessionId },
});
const evaluator = (parentSessionId) => ({
  parentSessionId,
  relation: { kind: "evaluator", parentSessionId },
});
const evaluatorInspecting = (parentSessionId) => ({
  parentSessionId,
  relation: { kind: "evaluator", parentSessionId, inspecting: true },
});
const fork = (originSessionId) => ({ parentSessionId: originSessionId, relation: { kind: "fork", originSessionId } });

test("a fork is a row of its own beside its source, not a child of it (#237)", () => {
  const roots = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("fork", "2026-11-14T11:00:00Z", fork("main")),
  ]);
  assert.deepEqual(roots.map((node) => node.session.id), ["fork", "main"]);
  assert.ok(roots.every((node) => node.children.length === 0));
});

test("subagents and side chats nest under their parent; a fork's subagents under the fork", () => {
  const roots = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("a1", "2026-11-14T10:01:00Z", subagent("main")),
    session("side", "2026-11-14T10:02:00Z", { parentSessionId: "main", relation: { kind: "side", parentSessionId: "main" } }),
    session("fork", "2026-11-14T09:00:00Z", fork("main")),
    session("f1", "2026-11-14T09:01:00Z", subagent("fork")),
    session("nested", "2026-11-14T10:03:00Z", subagent("a1")),
  ]);
  assert.deepEqual(roots.map((node) => node.session.id), ["main", "fork"]);
  const [main, forkNode] = roots;
  assert.deepEqual(main.children.map((node) => node.session.id), ["side", "a1"]);
  assert.deepEqual(main.children[1].children.map((node) => node.session.id), ["nested"]);
  assert.deepEqual(forkNode.children.map((node) => node.session.id), ["f1"]);
  assert.equal(countTreeDescendants(main), 3);
  assert.equal(countTreeDescendants(forkNode), 1);
  assert.ok(treeContainsSession(main, "nested"));
  assert.ok(!treeContainsSession(main, "f1"));
});

test("a subagent whose parent is not listed stays visible as a root", () => {
  const roots = buildSessionTree([session("orphan", "2026-11-14T10:00:00Z", subagent("gone"))]);
  assert.deepEqual(roots.map((node) => node.session.id), ["orphan"]);
});

test("every live session collapsed under a row is counted, so its fold head breathes", () => {
  // The fold toggle's mark is the family's stack, and its number is the sum of everything
  // nested: a delegated run, a side chat the reader drives, the supervisor's evaluator reading
  // the worker. Any of them live is "work going under this row", so any of them breathes.
  const [main] = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("running", "2026-11-14T10:01:00Z", run("main", "running")),
    session("queued", "2026-11-14T10:02:00Z", run("main", "queued")),
    session("done", "2026-11-14T10:03:00Z", run("main", "completed")),
    session("side", "2026-11-14T10:04:00Z", sideChat("main")),
    session("judge", "2026-11-14T10:06:00Z", evaluator("main")),
    session("nested", "2026-11-14T10:05:00Z", run("running", "running")),
  ]);
  assert.equal(countRunningFamilySessions(main, new Set()), 3,
    "running and queued, plus the live run's own live child; a completed run, an idle side chat and an idle evaluator do not count");
  assert.equal(countRunningFamilySessions(main, new Set(["done", "side", "judge"])), 6,
    "the live set answers for a run the file calls done, for a side chat with no status of its own, and for a worker's evaluator");
  assert.equal(countRunningFamilySessions(main, new Set(["main"])), 3,
    "the parent's own run is not one of its children's");
  const done = main.children.find((node) => node.session.id === "done");
  assert.equal(countRunningFamilySessions(done, new Set()), 0, "a finished run with no children of its own");
});

test("an evaluator whose inspection is in flight counts as the family's live work", () => {
  // The evaluator's own mark is its transcript: the brief is delivered and the verdict answer is
  // not written (`inspecting`, stamped by /api/sessions) — the fact the chat prints
  // `Waiting for model…` over. The live registry alone misses it when a slow local model's
  // inspection outlives the wrapper's reporting window, and the row that sits under the worker
  // would show the shield while the page under it waits for the model.
  const [main] = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("judge", "2026-11-14T10:06:00Z", evaluatorInspecting("main")),
  ]);
  assert.equal(countRunningFamilySessions(main, new Set()), 1,
    "the fold head breathes on the evaluator's own mark with an empty live set");
  assert.equal(countRunningFamilySessions(main, new Set(["judge"])), 1,
    "the live set and the mark name the same evaluator once, not twice");
});

test("a row is live when its own session, or a run nested under it, is running", () => {
  // The project group's running chip and its preview window count rows this way:
  // a running subagent is only reachable through its parent's row.
  const roots = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("quiet", "2026-11-14T10:01:00Z"),
    session("side", "2026-11-14T10:02:00Z", sideChat("main")),
    session("nested", "2026-11-14T10:03:00Z", run("side", "running")),
  ]);
  const byId = new Map(roots.map((node) => [node.session.id, node]));
  assert.ok(treeHasRunningSession(byId.get("main"), new Set(["main"])), "the row's own session");
  assert.ok(treeHasRunningSession(byId.get("main"), new Set(["side"])), "a live side chat under it");
  assert.ok(treeHasRunningSession(byId.get("main"), new Set(["nested"])), "a run under the side chat");
  assert.ok(!treeHasRunningSession(byId.get("quiet"), new Set(["main"])), "another row's run is not this row's");
  assert.ok(!treeHasRunningSession(byId.get("main"), new Set()));
});

test("a row has a result to read when it, or a run nested under it, is unread", () => {
  // An unread row leads the completed rows of an open project: a finished row with unread output
  // is an answer waiting for the user, and a run under a row counts with its family. Live work and
  // a prompt waiting for its moment lead it (lib/chat-groups.ts).
  const roots = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("quiet", "2026-11-14T10:01:00Z"),
    session("side", "2026-11-14T10:02:00Z", sideChat("main")),
    session("nested", "2026-11-14T10:03:00Z", subagent("side")),
  ]);
  const byId = new Map(roots.map((node) => [node.session.id, node]));
  assert.ok(treeHasUnreadSession(byId.get("main"), new Set(["main"])));
  assert.ok(treeHasUnreadSession(byId.get("main"), new Set(["side"])));
  assert.ok(treeHasUnreadSession(byId.get("main"), new Set(["nested"])));
  assert.ok(!treeHasUnreadSession(byId.get("quiet"), new Set(["main"])));
  assert.ok(!treeHasUnreadSession(byId.get("main"), new Set()));
});

test("a row waits on a scheduled prompt when it, a run under it, or the row itself is the send", () => {
  // The tier that puts a conversation holding a Send Later prompt under the live rows and above
  // the completed ones is answered by the same tree the row's clock mark reads.
  const roots = buildSessionTree([
    session("main", "2026-11-14T10:00:00Z"),
    session("quiet", "2026-11-14T10:01:00Z"),
    session("side", "2026-11-14T10:02:00Z", sideChat("main")),
    session("nested", "2026-11-14T10:03:00Z", subagent("side")),
    session("send", "2026-11-14T10:04:00Z", { transient: true, sendLater: { taskId: "task-1", atMs: 1, paused: false } }),
  ]);
  const byId = new Map(roots.map((node) => [node.session.id, node]));
  assert.ok(treeHasSendLaterSession(byId.get("main"), new Set(["main"])));
  assert.ok(treeHasSendLaterSession(byId.get("main"), new Set(["side"])));
  assert.ok(treeHasSendLaterSession(byId.get("main"), new Set(["nested"])));
  assert.ok(treeHasSendLaterSession(byId.get("send"), new Set()), "the synthetic row for a send with no file marks itself");
  assert.ok(!treeHasSendLaterSession(byId.get("quiet"), new Set(["main"])));
  assert.ok(!treeHasSendLaterSession(byId.get("main"), new Set()));
});

test("unfolded rows are remembered newest last, deduplicated and capped", () => {
  assert.deepEqual(parseExpandedSubagentRows(null), []);
  assert.deepEqual(parseExpandedSubagentRows(["a", 3, "", "b", "a"]), ["a", "b"]);
  assert.deepEqual(nextExpandedSubagentRows(["a", "b"], "a", true), ["b", "a"]);
  assert.deepEqual(nextExpandedSubagentRows(["a", "b"], "a", false), ["b"]);
  const many = Array.from({ length: MAX_EXPANDED_SUBAGENT_ROWS }, (_, index) => `s${index}`);
  const next = nextExpandedSubagentRows(many, "new", true);
  assert.equal(next.length, MAX_EXPANDED_SUBAGENT_ROWS);
  assert.equal(next.at(-1), "new");
  assert.ok(!next.includes("s0"));
});


test("multiple evaluator forks stay beneath their worker in creation order", () => {
  const roots = buildSessionTree([
    session("worker", "2026-11-14T10:00:00Z"),
    session("eval-old", "2026-11-14T10:04:00Z", {
      created: "2026-11-14T10:01:00Z",
      parentSessionId: "worker",
      relation: { kind: "evaluator", parentSessionId: "worker" },
    }),
    session("eval-new", "2026-11-14T10:05:00Z", {
      created: "2026-11-14T10:02:00Z",
      parentSessionId: "worker",
      relation: { kind: "evaluator", parentSessionId: "worker" },
    }),
  ]);
  assert.deepEqual(roots.map((node) => node.session.id), ["worker"]);
  assert.deepEqual(roots[0].children.map((node) => node.session.id), ["eval-old", "eval-new"]);
});

test("a provisional Send Later title survives after navigation clears the optimistic prop", async () => {
  const { includeOptimisticSession, retainOptimisticSessionRows } = await jiti.import("./sidebar-session-nodes.ts");
  const provisional = session("scheduled-session", "2026-11-14T10:02:00Z", {
    messageCount: 0,
    firstMessage: "Review the architecture tomorrow",
    transient: true,
    path: "",
  });
  const visibleBeforeNavigation = includeOptimisticSession([], provisional);
  const staleCatalogue = [session("scheduled-session", "2026-11-14T10:03:00Z", {
    messageCount: 0,
    firstMessage: "(no messages)",
  })];
  const afterOpeningNewSession = retainOptimisticSessionRows(staleCatalogue, visibleBeforeNavigation);
  assert.equal(afterOpeningNewSession[0].firstMessage, "Review the architecture tomorrow");
  assert.equal(afterOpeningNewSession[0].messageCount, 0);
  assert.equal(afterOpeningNewSession[0].transient, true);
  const persisted = [session("scheduled-session", "2026-11-14T10:04:00Z", {
    messageCount: 1,
    firstMessage: "Review the architecture tomorrow",
  })];
  const afterPromptArrives = retainOptimisticSessionRows(persisted, afterOpeningNewSession);
  assert.equal(afterPromptArrives[0].firstMessage, "Review the architecture tomorrow");
  assert.equal(afterPromptArrives[0].messageCount, 1);
  assert.equal(afterPromptArrives[0].transient, undefined);
});

test("re-merging an already preserved Send Later row is referentially stable", async () => {
  const { includeOptimisticSession } = await jiti.import("./sidebar-session-nodes.ts");
  const optimistic = session("scheduled-session", "2026-11-14T10:02:00Z", {
    messageCount: 0,
    firstMessage: "Review the architecture tomorrow",
    transient: true,
    path: "",
  });
  const stale = session("scheduled-session", "2026-11-14T10:03:00Z", {
    messageCount: 0,
    firstMessage: "(no messages)",
  });
  const first = includeOptimisticSession([stale], optimistic);
  assert.equal(first[0].firstMessage, optimistic.firstMessage);
  assert.equal(first[0].transient, true);

  const second = includeOptimisticSession(first, optimistic);
  assert.equal(second, first, "an already merged provisional row must not produce a new array");
});

test("a newly created session is visible before the server catalogue catches up, without duplicates", async () => {
  const { includeOptimisticSession } = await jiti.import("./sidebar-session-nodes.ts");
  const optimistic = session("new-session", "2026-11-14T10:02:00Z", { transient: true, path: "" });
  const existing = session("existing", "2026-11-14T10:00:00Z");

  assert.deepEqual(
    includeOptimisticSession([existing], optimistic).map((item) => item.id),
    ["existing", "new-session"],
    "the newly created session is included immediately while the disk scan is still behind",
  );
  assert.deepEqual(
    includeOptimisticSession([existing, optimistic], optimistic).map((item) => item.id),
    ["existing", "new-session"],
    "the server-loaded row replaces the optimistic copy without duplication",
  );

  const staleEmpty = session("new-session", "2026-11-14T10:03:00Z", {
    messageCount: 0,
    firstMessage: "(no messages)",
  });
  const preserved = includeOptimisticSession([existing, staleEmpty], optimistic);
  assert.equal(preserved[1].firstMessage, "new-session");
  assert.equal(preserved[1].messageCount, 1);
  assert.equal(preserved[1].transient, true,
    "an early catalogue row with zero messages must not hide the optimistic prompt title");

  const persisted = session("new-session", "2026-11-14T10:04:00Z", {
    messageCount: 1,
    firstMessage: "Persisted prompt",
  });
  const hydrated = includeOptimisticSession([existing, persisted], optimistic);
  assert.equal(hydrated[1].firstMessage, "Persisted prompt");
  assert.equal(hydrated[1].transient, undefined,
    "once the prompt is persisted, the server's authoritative row takes over");

  const scheduled = session("scheduled-session", "2026-11-14T10:02:00Z", {
    messageCount: 0,
    firstMessage: "Review the architecture tomorrow",
    transient: true,
    path: "",
  });
  const scheduledStaleEmpty = session("scheduled-session", "2026-11-14T10:03:00Z", {
    messageCount: 0,
    firstMessage: "(no messages)",
  });
  const scheduledPreserved = includeOptimisticSession([existing, scheduledStaleEmpty], scheduled);
  assert.equal(scheduledPreserved[1].firstMessage, "Review the architecture tomorrow");
  assert.equal(scheduledPreserved[1].messageCount, 0,
    "a scheduled prompt is a title, not a transcript message");
  assert.equal(scheduledPreserved[1].transient, true,
    "the empty server row must not replace the Send Later session's provisional title");

  assert.deepEqual(includeOptimisticSession([existing], null), [existing]);
});
