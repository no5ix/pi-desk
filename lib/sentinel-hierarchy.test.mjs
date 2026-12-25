import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildSessionTree } = await jiti.import("./sidebar-session-nodes.ts");
const { isHiddenRelation } = await jiti.import("./session-family.ts");
test("sentinel nests under its worker, not as a top-level row", () => {
  assert.equal(isHiddenRelation({ kind: "sentinel", parentSessionId: "w1" }), true);
  const sessions = [
    { id: "w1", path: "/s/w1.jsonl", cwd: "/p", created: "2026-01-01T00:00:00Z", modified: "2026-01-02T00:00:00Z", messageCount: 1, firstMessage: "w1" },
    { id: "s1", path: "/s/s1.jsonl", cwd: "/p", created: "2026-01-01T00:00:00Z", modified: "2026-01-02T00:00:00Z", messageCount: 1, firstMessage: "s1", relation: { kind: "sentinel", parentSessionId: "w1" } },
    { id: "w2", path: "/s/w2.jsonl", cwd: "/p", created: "2026-01-01T00:00:00Z", modified: "2026-01-02T00:00:00Z", messageCount: 1, firstMessage: "w2" },
    { id: "s2", path: "/s/s2.jsonl", cwd: "/p", created: "2026-01-01T00:00:00Z", modified: "2026-01-02T00:00:00Z", messageCount: 1, firstMessage: "s2", relation: { kind: "sentinel", parentSessionId: "w2" } },
  ];
  const roots = buildSessionTree(sessions);
  assert.deepEqual(roots.map((n) => n.session.id), ["w1", "w2"]);
  assert.deepEqual(roots[0].children.map((n) => n.session.id), ["s1"]);
  assert.deepEqual(roots[1].children.map((n) => n.session.id), ["s2"]);
});
