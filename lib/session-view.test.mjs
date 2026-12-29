// The bounded live-session read: the runtime answers the *projection* the route shows, never the
// whole entries array. These tests drive the projection over a fixture manager and assert the
// windowing contract - the sizes are the point: a page read crosses the socket with the window,
// the cumulative numbers, and the projected tree, and nothing else.
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { buildSessionViewPayload, clearSessionViewStatsCacheForTests, noticeModelLookupFor } = await jiti.import("./session-view.ts");

function userEntry(id, parentId, text, timestamp) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", content: [{ type: "text", text }], timestamp },
  };
}

function assistantEntry(id, parentId, text, usage, timestamp) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      usage,
      model: "test-model",
      provider: "test",
      stopReason: "endTurn",
      timestamp,
    },
  };
}

/** A linear chain of four turns (u1/a1, u2/a2) ending at `a2`. */
function fixtureEntries() {
  return [
    userEntry("u1", null, "first prompt", "2025-01-01T00:00:00.000Z"),
    assistantEntry("a1", "u1", "first reply", { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }, "2025-01-01T00:00:05.000Z"),
    userEntry("u2", "a1", "second prompt", "2025-01-01T00:01:00.000Z"),
    assistantEntry("a2", "u2", "second reply", { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } }, "2025-01-01T00:01:10.000Z"),
  ];
}

/**
 * The tree: a1 -> b2 -> c3 with c3 branching to d4 and e5. The projection keeps roots and branch
 * points and compresses the linear run, so `b2` is not a projected node.
 */
function fixtureTree() {
  const node = (entry, children = []) => ({ entry, children });
  const a1 = node({ id: "a1", parentId: null, type: "message", timestamp: "2025-01-01T00:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "first reply" }] } });
  const b2 = node({ id: "b2", parentId: "a1", type: "message", timestamp: "2025-01-01T00:00:40.000Z", message: { role: "user", content: [{ type: "text", text: "middle prompt" }] } }, []);
  const d4 = node({ id: "d4", parentId: "c3", type: "message", timestamp: "2025-01-01T00:02:00.000Z", message: { role: "user", content: [{ type: "text", text: "branch one" }] } });
  const e5 = node({ id: "e5", parentId: "c3", type: "message", timestamp: "2025-01-01T00:03:00.000Z", message: { role: "user", content: [{ type: "text", text: "branch two" }] } });
  const c3 = node({ id: "c3", parentId: "b2", type: "message", timestamp: "2025-01-01T00:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "prompt at the fork" }] } }, [d4, e5]);
  b2.children = [c3];
  a1.children = [b2];
  return [a1];
}

function fixtureManager(entries, tree) {
  return {
    getEntries: () => entries,
    getBranch: () => entries,
    getLeafId: () => entries[entries.length - 1]?.id ?? null,
    getTree: () => tree ?? fixtureTree(),
    getHeader: () => ({ id: "session-1", cwd: "/repo", timestamp: "2025-01-01T00:00:00.000Z" }),
    getSessionName: () => "named session",
  };
}

const identity = { sessionId: "session-1", sessionFile: "/repo/.pi/sessions/session-1.jsonl", cwd: "/repo" };

test("detail mode windows the context to the tail and keeps cumulative stats over all entries", () => {
  const payload = buildSessionViewPayload(fixtureManager(fixtureEntries()), undefined, { mode: "detail", tail: 2 }, identity);
  assert.equal(payload.mode, "detail");
  assert.equal(payload.entryCount, 4);
  assert.equal(payload.latestEntryId, "a2");
  assert.equal(payload.leafId, "a2");
  // The window is the tail the browser asked for, not the whole transcript: exactly the newest
  // two entries cross the wire.
  assert.equal(payload.context.messages.length, 2);
  assert.equal(payload.context.messages[1].content[0].text, "second reply");
  // Stats stay cumulative over ALL entries, compaction history included - the window is for the
  // transcript, never for the counters.
  assert.equal(payload.stats.totalMessages, 4);
  assert.equal(payload.stats.tokens.input, 300);
  assert.ok(Math.abs(payload.stats.cost - 0.03) < 1e-9);
  assert.equal(payload.sessionName, "named session");
  assert.equal(payload.subagent, null);
  // The context reading rides the detail payload: the fixture answers on a model with no
  // recorded window (nothing in models.json, nothing in pi's catalog), so the reading is null -
  // the honest answer - and a windowed model fills it with { tokens, contextWindow, percent }.
  // The chip's percentage on a runtime-held conversation depends on this field being here at all.
  assert.equal(payload.contextUsage, null, "window unknown: the reading is null, not a made-up number");
});

// A windowed model answers the chip's whole sentence: the runtime projection carries the
// reading, not just the cumulative stats. Built-in provider through pi's own catalog, so the
// window cannot drift here (same probe as lib/session-context-usage.test.mjs).
test("detail mode answers a real context reading for a model with a recorded window", async () => {
  const { getBuiltinModels, getBuiltinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const probe = getBuiltinProviders()
    .map((provider) => ({ provider, model: getBuiltinModels(provider).find((m) => (m.contextWindow ?? 0) > 0) }))
    .find((found) => found.model);
  assert.ok(probe?.model, "the built-in catalog carries context windows");
  const entries = [
    { type: "model_change", id: "m1", parentId: null, timestamp: "2025-01-01T00:00:00.000Z", provider: probe.provider, modelId: probe.model.id },
    userEntry("u1", "m1", "prompt", "2025-01-01T00:00:01.000Z"),
    {
      type: "message", id: "a1", parentId: "u1", timestamp: "2025-01-01T00:00:05.000Z",
      message: {
        role: "assistant", content: [{ type: "text", text: "reply" }],
        usage: { input: 1_200, output: 50, cacheRead: 300, cacheWrite: 0, cost: { total: 0 } },
        provider: probe.provider, model: probe.model.id, stopReason: "endTurn", timestamp: "2025-01-01T00:00:05.000Z",
      },
    },
  ];
  const payload = buildSessionViewPayload(fixtureManager(entries), undefined, { mode: "detail", tail: 50 }, identity);
  assert.ok(payload.contextUsage, "a windowed model gives the live projection a real reading");
  assert.equal(payload.contextUsage.contextWindow, probe.model.contextWindow);
  assert.ok(payload.contextUsage.tokens >= 1_550, `the measured turn (${payload.contextUsage.tokens})`);
  assert.ok(payload.contextUsage.percent > 0 && payload.contextUsage.percent < 100);
});

test("detail mode sends the projected tree flat plus only the projected entries", () => {
  const payload = buildSessionViewPayload(fixtureManager(fixtureEntries()), undefined, { mode: "detail", tail: 50 }, identity);
  const ids = payload.tree.map((n) => n.id);
  assert.deepEqual(ids, ["a1", "c3", "d4", "e5"]);
  // The linear run (`b2`) is compressed: its entry is not among the transferred entries. A
  // 50 MB transcript with one branch point crosses with a handful of entries here, not 50 MB.
  const entryIds = payload.treeEntries.map((e) => e.id);
  assert.deepEqual(entryIds.slice().sort(), ["a1", "c3", "d4", "e5"]);
  assert.ok(!entryIds.includes("b2"));
  for (const flat of payload.tree) {
    assert.ok(Array.isArray(flat.children));
    assert.ok(!("entry" in flat));
  }
});

test("detail mode summaryTree keeps ids and previews without entry payloads", () => {
  const payload = buildSessionViewPayload(fixtureManager(fixtureEntries()), undefined, { mode: "detail", tail: 50, summaryTree: true }, identity);
  assert.equal(payload.summaryTree, true);
  assert.deepEqual(payload.tree.map((n) => n.id), ["a1", "c3", "d4", "e5"]);
});

test("context mode pages upward from `before` and excludes the cursor entry", () => {
  const payload = buildSessionViewPayload(
    fixtureManager(fixtureEntries()),
    undefined,
    { mode: "context", tail: 2, before: "a1" },
    identity,
  );
  const ids = payload.noticesContext.entryIds ?? [];
  // `before` is the oldest entry already on the client: the page is its ancestors, excluding it.
  assert.ok(!ids.includes("a1"));
  assert.deepEqual(ids, ["u1"]);
  assert.equal(payload.before, "a1");
  assert.equal(payload.tail, 2);
  assert.ok(payload.noticesContext);
});

test("context mode projects the leaf window when there is no cursor", () => {
  const payload = buildSessionViewPayload(fixtureManager(fixtureEntries()), undefined, { mode: "context", tail: 3 }, identity);
  assert.equal(payload.before, null);
  const texts = payload.noticesContext.messages.map((m) => m.content?.[0]?.text);
  // The window is the newest `tail` entries of the leaf's line, projected as messages.
  assert.deepEqual(texts, ["first reply", "second prompt", "second reply"]);
});

test("context mode reads the wire's null leafId as \"no leaf named\", not the leaf of nothing", () => {
  // The chat's pagination hot path is this call, and the route sends `leafId: null` when the
  // browser named no leaf (app/api/sessions/[id]/context/route.ts, the live branch). Passing that
  // null into `buildSessionContext` asks for the context of a leaf that does not exist, and it
  // answers the empty window by contract. Measured on a live 1,200-entry session: this call
  // returned `{ messages: [], oldestEntryId: null, hasMore: false }`, the page wrote it as the
  // file's word, and the reader lost the rows on screen, the paging cursor and the
  // "Load earlier messages" row — with 204 real rows still behind the top of the window.
  const payload = buildSessionViewPayload(
    fixtureManager(fixtureEntries()),
    undefined,
    { mode: "context", tail: 3, leafId: null },
    identity,
  );
  assert.deepEqual(payload.noticesContext.entryIds, ["a1", "u2", "a2"]);
  assert.equal(payload.noticesContext.oldestEntryId, "a1");
  assert.equal(payload.noticesContext.hasMore, true);
});

test("stats mode answers the cumulative summary and memoises it per unchanged session", () => {
  clearSessionViewStatsCacheForTests();
  const manager = fixtureManager(fixtureEntries());
  const first = buildSessionViewPayload(manager, undefined, { mode: "stats" }, identity);
  assert.equal(first.summary.tokens.input, 300);
  assert.ok(Math.abs(first.summary.cost - 0.03) < 1e-9);
  assert.equal(first.summary.toolCalls, 0);

  // Same entries, same leaf, same last id: the memo answers (the switcher polls this every few
  // seconds while agents run; recomputing over 50k entries per poll is the load memoising).
  const second = buildSessionViewPayload(manager, undefined, { mode: "stats" }, identity);
  assert.deepEqual(second.summary, first.summary);

  // A new entry moves the key: the summary recomputes and the counters move with it.
  const grown = fixtureEntries();
  grown.push(assistantEntry("a3", "a2", "third reply", { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } }, "2025-01-01T00:02:00.000Z"));
  const third = buildSessionViewPayload(fixtureManager(grown), undefined, { mode: "stats" }, identity);
  assert.equal(third.summary.tokens.input, 350);
  assert.ok(Math.abs(third.summary.cost - 0.035) < 1e-9);
});

test("stats mode counts usage recorded by compaction entries, not only visible messages", () => {
  clearSessionViewStatsCacheForTests();
  const entries = fixtureEntries();
  entries.splice(2, 0, {
    type: "compaction",
    id: "cmp",
    parentId: "a1",
    timestamp: "2025-01-01T00:00:50.000Z",
    summary: "compacted history",
    firstKeptEntryId: "u2",
    tokensBefore: 9000,
    usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.09 } },
  });
  const payload = buildSessionViewPayload(fixtureManager(entries), undefined, { mode: "stats" }, identity);
  // The compaction's usage is history that left the context; the counters keep it (monotonic).
  assert.equal(payload.summary.tokens.input, 1200);
  assert.ok(Math.abs(payload.summary.cost - 0.12) < 1e-9);
});

test("notice model lookup answers only the session's own model price", () => {
  const lookup = noticeModelLookupFor({ model: { provider: "anthropic", id: "claude-x", cost: { cacheRead: 0.3 } } });
  assert.deepEqual(lookup?.getModel("anthropic", "claude-x")?.cost, { cacheRead: 0.3 });
  assert.equal(lookup?.getModel("anthropic", "claude-other"), undefined);
  assert.equal(noticeModelLookupFor(undefined), undefined);
  assert.equal(noticeModelLookupFor({}), undefined);
});


test("context mode reports the explicitly requested branch, not the manager active leaf", () => {
  const payload = buildSessionViewPayload(
    fixtureManager(fixtureEntries()),
    undefined,
    { mode: "context", leafId: "a1", tail: 2 },
    identity,
  );
  assert.equal(payload.leafId, "a1");
  assert.equal(payload.noticesContext.branchToken, "a1");
  assert.deepEqual(payload.noticesContext.entryIds, ["u1", "a1"]);
});

test("context mode projects forward pages from the active branch cursor", () => {
  const payload = buildSessionViewPayload(
    fixtureManager(fixtureEntries()),
    undefined,
    { mode: "context", leafId: "a2", after: "a1", tail: 2 },
    identity,
  );
  assert.deepEqual(payload.noticesContext.entryIds, ["u2", "a2"]);
  assert.equal(payload.noticesContext.cursorFound, true);
  assert.equal(payload.noticesContext.newestEntryId, "a2");
  assert.equal(payload.noticesContext.hasLater, false);
});

test("context mode marks a forward cursor from another branch as invalid", () => {
  const payload = buildSessionViewPayload(
    fixtureManager(fixtureEntries()),
    undefined,
    { mode: "context", leafId: "a2", after: "not-on-branch", tail: 2 },
    identity,
  );
  assert.equal(payload.noticesContext.cursorFound, false);
  assert.deepEqual(payload.noticesContext.entryIds, []);
});
