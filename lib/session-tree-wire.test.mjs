// The session tree's wire format: flat on the socket, nested in the routes that read it.
//
// The bug this suite pins: a session's tree is a chain as long as the session, and the runtime
// answered it nested. The answer was then serialized - and a nested tree of a normal session is
// thousands of levels deep, which is where it died. `JSON.stringify` recursed and overflowed the
// stack; the wire sanitizer's depth cap replaced a deep node's `children` with the string
// "[max depth]"; and every tree node's `entry` became "[circular]" because `getEntries()` and
// `getTree()` hand out the same entry objects. Opening a live session answered HTTP 500 with
// "Cannot read properties of undefined (reading 'length')".
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { flattenSessionTree, rebuildSessionTree } = await jiti.import("./session-tree-wire.ts");
const { projectTreeForResponse } = await jiti.import("./project-tree.ts");
const { getLiveSessionView, setRuntimeRequestHandlerForTests } = await jiti.import("./runtime-client.ts");

// ---------------------------------------------------------------------------
// The format, on its own
// ---------------------------------------------------------------------------

function chainEntries(count) {
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      type: "message",
      id: `e${i}`,
      parentId: i === 0 ? null : `e${i - 1}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}` },
    });
  }
  return entries;
}

/** The nested shape `SessionManager.getTree()` returns: a chain, one node per entry. */
function nestedChain(entries, labels = {}) {
  const nodes = entries.map((entry) => ({
    entry,
    children: [],
    ...(labels[entry.id] ? { label: labels[entry.id], labelTimestamp: `${entry.timestamp}Z` } : {}),
  }));
  for (let i = 1; i < nodes.length; i++) nodes[i - 1].children.push(nodes[i]);
  return nodes[0] ? [nodes[0]] : [];
}

test("a session's tree is flattened, so the wire never carries a chain", () => {
  const entries = chainEntries(5000);
  const flat = flattenSessionTree(nestedChain(entries));

  assert.equal(flat.length, entries.length, "one flat node per entry");
  assert.equal(flat[0].id, "e0");
  assert.deepEqual(flat[0].children, ["e1"]);
  assert.deepEqual(flat[1].children, ["e2"]);
  assert.deepEqual(flat.at(-1).children, []);

  // The serialization the socket performs. Nested, this is where the runtime process died.
  const json = JSON.stringify(flat);
  assert.ok(json.length > 0);
  assert.deepEqual(JSON.parse(json).length, entries.length);
});

test("rebuilding gives the routes the tree shape back, in order, with the same entry objects", () => {
  const entries = chainEntries(200);
  const tree = rebuildSessionTree(flattenSessionTree(nestedChain(entries)), entries);

  assert.equal(tree.length, 1, "one root");
  let walked = tree[0];
  let hops = 0;
  while (walked.children.length === 1) {
    walked = walked.children[0];
    hops += 1;
  }
  assert.equal(hops, entries.length - 1, "the chain is as long as the session");
  assert.equal(walked.entry.id, `e${entries.length - 1}`);
  assert.equal(tree[0].entry, entries[0], "a node carries the entry of the same id");
});

test("branch order, labels, roots, and orphans survive the flat form", () => {
  const entries = [
    { type: "message", id: "root", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "root" } },
    { type: "message", id: "left", parentId: "root", timestamp: "2026-01-01T00:01:00.000Z", message: { role: "assistant", content: "left" } },
    { type: "message", id: "right", parentId: "root", timestamp: "2026-01-01T00:02:00.000Z", message: { role: "assistant", content: "right" } },
    { type: "message", id: "orphan", parentId: "gone", timestamp: "2026-01-01T00:03:00.000Z", message: { role: "user", content: "orphan" } },
  ];
  // The SDK sorts a node's children by timestamp; that order is the tree's, and it must survive.
  const root = {
    entry: entries[0],
    label: "kept",
    labelTimestamp: "2026-01-01T00:04:00.000Z",
    children: [
      { entry: entries[1], children: [] },
      { entry: entries[2], children: [] },
    ],
  };
  const tree = rebuildSessionTree(flattenSessionTree([root, { entry: entries[3], children: [] }]), entries);

  assert.equal(tree.length, 2, "the root and the orphan are both roots");
  assert.deepEqual(tree[0].children.map((node) => node.entry.id), ["left", "right"], "children keep their order");
  assert.equal(tree[0].label, "kept");
  assert.equal(tree[0].labelTimestamp, "2026-01-01T00:04:00.000Z");
  assert.equal(tree[1].entry.id, "orphan");
});

test("a self-parented entry is a root, and never its own child", () => {
  const entry = { type: "message", id: "loop", parentId: "loop", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "loop" } };
  const node = { entry, children: [] };
  node.children.push(node);
  const tree = rebuildSessionTree(flattenSessionTree([node]), [entry]);

  assert.equal(tree.length, 1);
  assert.deepEqual(tree[0].children, []);
});

test("a node whose entry is not in the answer is not a row that opens nothing", () => {
  const entries = [{ type: "message", id: "a", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "a" } }];
  const tree = rebuildSessionTree([{ id: "ghost", parentId: null, children: [] }, { id: "a", parentId: null, children: ["ghost"] }], entries);
  assert.deepEqual(tree, [{ entry: entries[0], children: [] }]);
});

// ---------------------------------------------------------------------------
// The seam: the runtime's answer, serialized, through the client
// ---------------------------------------------------------------------------

const agentDir = mkdtempSync(join(tmpdir(), "pi-tree-wire-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const { RuntimeHost } = await jiti.import("../runtime/host.ts");
const host = new RuntimeHost({
  runtimeId: "rt-tree-wire",
  cwd: process.cwd(),
  agentDir,
  appVersion: "test",
  startedAt: Date.now(),
  stateDir: join(agentDir, "runtime"),
  log: () => undefined,
});
host.boot();

// The handler is the transport: the host's dispatch, then the JSON round trip the socket performs.
// Skipping the round trip would hide the recursion that overflowed the stack.
setRuntimeRequestHandlerForTests(async (method, params) => {
  const value = await host.call(method, params ?? {}, {});
  return JSON.parse(JSON.stringify(value));
});

test.after(() => {
  setRuntimeRequestHandlerForTests(null);
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

function installWrapper(t, sessionId, entries) {
  const tree = nestedChain(entries, { e1: "a label" });
  const wrapper = {
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => undefined,
    sessionId,
    sessionFile: join(agentDir, `${sessionId}.jsonl`),
    cwd: agentDir,
    inner: {
      sessionId,
      modelRuntime: undefined,
      sessionManager: {
        getEntries: () => entries,
        getLeafId: () => entries.at(-1)?.id ?? null,
        getTree: () => tree,
        getHeader: () => ({ id: sessionId, timestamp: entries[0]?.timestamp ?? "", cwd: agentDir }),
        getSessionName: () => null,
        getSessionPath: () => wrapper.sessionFile,
      },
    },
  };
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[sessionId, wrapper]]);
  t.after(() => { globalThis.__piSessions = previous; });
  return wrapper;
}

test("a live session's tree arrives complete, and the route's projection runs on it", async (t) => {
  const sessionId = "01a23000-0000-7000-8000-000000000001";
  const entries = chainEntries(5000);
  installWrapper(t, sessionId, entries);

  const view = await getLiveSessionView(sessionId);
  assert.ok(view, "the runtime holds the session");
  assert.equal(view.getEntries().length, entries.length);

  const tree = view.getTree();
  assert.equal(tree.length, 1);
  let walked = tree[0];
  let hops = 0;
  while (walked.children.length === 1) { walked = walked.children[0]; hops += 1; }
  assert.equal(hops, entries.length - 1, "no node was cut off at some depth");
  assert.equal(walked.entry.id, `e${entries.length - 1}`);
  assert.equal(tree[0].children[0].label, "a label", "the tree's own label field rides along");

  // The consumer that crashed: it walks the tree's children, and a string in a `children` slot made
  // it read a character as a node - "Cannot read properties of undefined (reading 'length')".
  const projected = projectTreeForResponse(tree);
  assert.equal(projected.length, 1);
  assert.ok(projected[0].children.length >= 1);

  // A label is the tree's own field, and it is on the node the route reads.
  const labelled = [];
  const stack = [...tree];
  while (stack.length) {
    const node = stack.pop();
    if (node.label) labelled.push(node.entry.id);
    stack.push(...node.children);
  }
  assert.deepEqual(labelled, ["e1"], "one label, on the node it was set on");
});

test("the wire carries the tree flat, never nested", async (t) => {
  const sessionId = "01a23000-0000-7000-8000-000000000002";
  const entries = chainEntries(50);
  installWrapper(t, sessionId, entries);

  const answer = JSON.parse(JSON.stringify(await host.call("session.manager", { sessionId }, {})));
  assert.ok(Array.isArray(answer.tree), "the tree is a list of nodes");
  assert.equal(answer.tree.length, entries.length);
  for (const node of answer.tree) {
    assert.equal(typeof node.id, "string");
    assert.ok(node.children.every((child) => typeof child === "string"), "children are ids, not nodes");
  }
  assert.equal(JSON.stringify(answer).includes("[circular]"), false, "an entry reached twice is a shared reference, not a cycle");
  assert.equal(JSON.stringify(answer).includes("[max depth]"), false, "nothing is far enough away to delete");
});

test("the wire carries the projection extras the branch rows read", () => {
  // Branch rows label themselves from branchPreview (and know a chain is real from
  // compressedEntryIds). projectTreeForResponse computes both; the runtime's flat wire
  // must carry them, or every row of a live session falls back to its entry type —
  // the "message" row that showed where the prompt label belonged.
  const roots = [{
    entry: { id: "a", parentId: null, type: "message", timestamp: "t" },
    children: [{ entry: { id: "b", parentId: "a", type: "message", timestamp: "t" }, children: [] }],
    compressedEntryIds: ["x1", "x2"],
    branchPreview: { role: "user", text: "first prompt" },
  }];
  const flat = flattenSessionTree(roots);
  assert.deepEqual(flat[0].compressedEntryIds, ["x1", "x2"]);
  assert.deepEqual(flat[0].branchPreview, { role: "user", text: "first prompt" });
  const rebuilt = rebuildSessionTree(flat, [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(rebuilt[0].compressedEntryIds, ["x1", "x2"]);
  assert.deepEqual(rebuilt[0].branchPreview, { role: "user", text: "first prompt" });
  // A node without extras gains nothing.
  assert.equal(flat[1].branchPreview, undefined);
  assert.equal(rebuilt[0].children[0].compressedEntryIds, undefined);
});
