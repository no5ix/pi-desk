import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const loadSubject = () => jiti.import("./history-rows.ts");

const rows = (prefix, count) => ({
  messages: Array.from({ length: count }, (_, index) => ({ role: "user", content: `${prefix}${index}` })),
  entryIds: Array.from({ length: count }, (_, index) => `${prefix}-${index}`),
});

test("prepend atomically keeps each message paired with its entry ID", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = rows("old", 2);
  const page = rows("older", 2);
  const result = historyRowsReducer(initial, { type: "prepend", ...page });
  assert.deepEqual(result.messages.map((message) => message.content), ["older0", "older1", "old0", "old1"]);
  assert.deepEqual(result.entryIds, ["older-0", "older-1", "old-0", "old-1"]);
  assert.equal(result.messages.length, result.entryIds.length);
});

test("append atomically keeps each message paired with its entry ID", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = rows("old", 2);
  const page = rows("new", 2);
  const result = historyRowsReducer(initial, { type: "append", ...page });
  assert.deepEqual(result.messages.map((message) => message.content), ["old0", "old1", "new0", "new1"]);
  assert.deepEqual(result.entryIds, ["old-0", "old-1", "new-0", "new-1"]);
});

test("replace atomically replaces both arrays", async () => {
  const { historyRowsReducer } = await loadSubject();
  const result = historyRowsReducer(rows("old", 2), { type: "replace", ...rows("fresh", 1) });
  assert.deepEqual(result.messages.map((message) => message.content), ["fresh0"]);
  assert.deepEqual(result.entryIds, ["fresh-0"]);
});

test("a page atomically commits its rows and directional cursor metadata", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("tail", 2),
    olderCursor: "tail-first",
    hasOlder: true,
    newerCursor: null,
    hasNewer: false,
    branchToken: "leaf-a",
  };
  const older = rows("older", 1);
  const afterOlder = historyRowsReducer(initial, {
    type: "page",
    direction: "older",
    ...older,
    olderCursor: "older-first",
    hasOlder: true,
    branchToken: "leaf-a",
  });
  assert.deepEqual(afterOlder.messages.map((message) => message.content), ["older0", "tail0", "tail1"]);
  assert.deepEqual(afterOlder.entryIds, ["older-0", "tail-0", "tail-1"]);
  assert.equal(afterOlder.olderCursor, "older-first");
  assert.equal(afterOlder.hasOlder, true);
  assert.equal(afterOlder.newerCursor, null, "an older page cannot overwrite the newer edge");
  assert.equal(afterOlder.hasNewer, false);
  assert.equal(afterOlder.branchToken, "leaf-a");

  const newer = rows("newer", 1);
  const afterNewer = historyRowsReducer(afterOlder, {
    type: "page",
    direction: "newer",
    ...newer,
    newerCursor: "newer-last",
    hasNewer: true,
    branchToken: "leaf-a",
  });
  assert.deepEqual(afterNewer.messages.map((message) => message.content), ["older0", "tail0", "tail1", "newer0"]);
  assert.equal(afterNewer.olderCursor, "older-first", "a newer page cannot overwrite the older edge");
  assert.equal(afterNewer.hasOlder, true);
  assert.equal(afterNewer.newerCursor, "newer-last");
  assert.equal(afterNewer.hasNewer, true);
});

test("forward pages are inserted at the retained boundary before concurrent live rows", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    messages: ["e950", "e1001", "e1002"].map((content) => ({ role: "user", content })),
    entryIds: ["e950", "e1001", "e1002"],
    newerCursor: "e950",
    hasNewer: true,
    branchToken: "leaf-a",
  };
  const page = {
    messages: ["e951", "e952", "e1001", "e1002"].map((content) => ({ role: "user", content })),
    entryIds: ["e951", "e952", "e1001", "e1002"],
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "newer",
    ...page,
    afterEntryId: "e950",
    newerCursor: "e1002",
    hasNewer: false,
    branchToken: "leaf-a",
  });
  assert.deepEqual(result.entryIds, ["e950", "e951", "e952", "e1001", "e1002"]);
  assert.deepEqual(result.messages.map((message) => message.content), result.entryIds);
  assert.equal(result.newerCursor, "e1002");
  assert.equal(result.hasNewer, false);
});

test("forward insertion falls back to the first overlap if retention evicted its boundary", async () => {
  const { insertNewerHistoryPageRows } = await loadSubject();
  const existingMessages = ["e1001", "e1002"].map((content) => ({ role: "user", content }));
  const result = insertNewerHistoryPageRows(
    ["e951", "e952", "e1001"].map((content) => ({ role: "user", content })),
    ["e951", "e952", "e1001"],
    existingMessages,
    ["e1001", "e1002"],
    "hidden-e950",
    "evicted-e950",
  );
  assert.deepEqual(result.entryIds, ["e951", "e952", "e1001", "e1002"]);
  assert.deepEqual(result.messages.map((message) => message.content), result.entryIds);
});

test("overlapping live rows still advance the forward insertion boundary", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    messages: ["e950", "e1001", "e1002"].map((content) => ({ role: "user", content })),
    entryIds: ["e950", "e1001", "e1002"],
    newerCursor: "hidden-e955",
    hasNewer: true,
    newerBoundaryEntryId: "e950",
    branchToken: "leaf-a",
  };
  const overlap = historyRowsReducer(initial, {
    type: "page",
    direction: "newer",
    messages: [{ role: "user", content: "e1001" }, { role: "user", content: "e1002" }],
    entryIds: ["e1001", "e1002"],
    afterEntryId: "hidden-e955",
    newerCursor: "e1002",
    hasNewer: true,
    branchToken: "leaf-a",
  });
  assert.deepEqual(overlap.entryIds, ["e950", "e1001", "e1002"]);
  assert.equal(overlap.newerBoundaryEntryId, "e1002",
    "rows already appended by the live stream still prove the page's visible boundary");
  const next = historyRowsReducer(overlap, {
    type: "page",
    direction: "newer",
    messages: [{ role: "user", content: "e1003" }],
    entryIds: ["e1003"],
    afterEntryId: "e1002",
    newerCursor: "e1003",
    hasNewer: false,
    branchToken: "leaf-a",
  });
  assert.deepEqual(next.entryIds, ["e950", "e1001", "e1002", "e1003"]);
});

test("an all-overlap forward page advances its boundary without adding duplicate rows", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    messages: ["e950", "e1001", "e1002"].map((content) => ({ role: "user", content })),
    entryIds: ["e950", "e1001", "e1002"],
    newerCursor: "hidden-e955",
    hasNewer: true,
    newerBoundaryEntryId: "e950",
    branchToken: "leaf-a",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "newer",
    messages: [],
    entryIds: [],
    afterEntryId: "hidden-e955",
    newerCursor: "e1002",
    hasNewer: true,
    newerBoundaryEntryId: "e1002",
    branchToken: "leaf-a",
  });
  assert.deepEqual(result.entryIds, initial.entryIds, "the live rows are not duplicated");
  assert.equal(result.newerBoundaryEntryId, "e1002",
    "the cursor can move past live rows without leaving the old insertion point behind");
});

test("forward paging falls back to the visible boundary when its raw cursor is hidden", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    messages: ["e950", "e1001"].map((content) => ({ role: "user", content })),
    entryIds: ["e950", "e1001"],
    newerCursor: "hidden-e955",
    hasNewer: true,
    newerBoundaryEntryId: "e950",
    branchToken: "leaf-a",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "newer",
    messages: [{ role: "user", content: "e956" }],
    entryIds: ["e956"],
    afterEntryId: "hidden-e955",
    newerCursor: "e956",
    hasNewer: true,
    branchToken: "leaf-a",
  });
  assert.deepEqual(result.entryIds, ["e950", "e956", "e1001"]);
  assert.equal(result.newerBoundaryEntryId, "e956",
    "the last visible row in the new page becomes the next forward boundary");
});

test("a replacement on a new branch cannot inherit the old forward boundary", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    messages: [{ role: "user", content: "shared" }, { role: "assistant", content: "old" }],
    entryIds: ["shared", "old"],
    newerCursor: "old-raw",
    hasNewer: true,
    newerBoundaryEntryId: "shared",
    branchToken: "old-leaf",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "replace",
    messages: [{ role: "user", content: "shared" }, { role: "assistant", content: "new-tail" }],
    entryIds: ["shared", "new-tail"],
    newerCursor: "new-raw",
    hasNewer: true,
    branchToken: "new-leaf",
  });
  assert.deepEqual(result.entryIds, ["shared", "new-tail"]);
  assert.equal(result.newerBoundaryEntryId, "new-tail");
});

test("stream reconciliation can update one side without discarding the other", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = rows("old", 2);
  const messagesUpdated = historyRowsReducer(initial, {
    type: "messages",
    update: (previous) => [...previous, { role: "assistant", content: "live" }],
  });
  assert.equal(messagesUpdated.messages.length, 3);
  assert.deepEqual(messagesUpdated.entryIds, initial.entryIds);
  const idsUpdated = historyRowsReducer(messagesUpdated, {
    type: "entryIds",
    update: (previous) => [...previous, "live-2"],
  });
  assert.deepEqual(idsUpdated.entryIds, ["old-0", "old-1", "live-2"]);
  assert.equal(idsUpdated.messages.length, idsUpdated.entryIds.length);
});


test("page deduplication drops entries already appended by the live stream", async () => {
  const { deduplicateHistoryPageRows } = await loadSubject();
  const messages = [
    { role: "assistant", content: "already streamed" },
    { role: "user", content: "new page row" },
    { role: "assistant", content: "also already streamed" },
  ];
  const result = deduplicateHistoryPageRows(messages, ["e1", "e2", "e3"], ["e1", "e3"]);
  assert.deepEqual(result.messages.map((message) => message.content), ["new page row"]);
  assert.deepEqual(result.entryIds, ["e2"]);
});

test("page deduplication preserves order and parallel arrays for unaddressed rows", async () => {
  const { deduplicateHistoryPageRows } = await loadSubject();
  const messages = [
    { role: "user", content: "first" },
    { role: "assistant", content: "second" },
    { role: "assistant", content: "third" },
  ];
  const result = deduplicateHistoryPageRows(messages, ["e1", "", "e3"], ["e1"]);
  assert.deepEqual(result.messages.map((message) => message.content), ["second", "third"]);
  assert.deepEqual(result.entryIds, ["", "e3"]);
  assert.equal(result.messages.length, result.entryIds.length);
});

test("a page deduplicates against live rows queued after the request callback", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("live", 2),
    entryIds: ["e2", "e3"],
    olderCursor: "e2",
    hasOlder: true,
    newerCursor: "e3",
    hasNewer: false,
    branchToken: "e3",
  };
  const page = {
    messages: [
      { role: "user", content: "older" },
      { role: "assistant", content: "overlap" },
    ],
    entryIds: ["e1", "e2"],
  };
  const result = historyRowsReducer(initial, {
    type: "page", direction: "older", ...page,
    olderCursor: "e1", hasOlder: true, branchToken: "e3",
  });
  assert.deepEqual(result.entryIds, ["e1", "e2", "e3"]);
  assert.deepEqual(result.messages.map((message) => message.content), ["older", "live0", "live1"]);
  assert.equal(result.messages.length, result.entryIds.length);
});

test("a live entry advances the branch token without changing the retained window", async () => {
  const { historyRowsReducer } = await loadSubject();
  const retained = rows("tail", 2);
  const state = {
    messages: retained.messages,
    entryIds: ["e1", "e2"],
    olderCursor: "e0",
    hasOlder: true,
    newerCursor: "e2",
    hasNewer: false,
    branchToken: "e2",
  };
  const advanced = historyRowsReducer(state, { type: "advance-branch", branchToken: "e3" });
  assert.deepEqual(advanced.messages, state.messages);
  assert.deepEqual(advanced.entryIds, state.entryIds);
  assert.equal(advanced.olderCursor, "e0");
  assert.equal(advanced.newerCursor, "e2");
  assert.equal(advanced.branchToken, "e3");
  const stalePage = historyRowsReducer(advanced, {
    type: "page", direction: "older",
    messages: rows("older", 1).messages, entryIds: ["e0"],
    olderCursor: null, hasOlder: false,
    branchToken: "e2",
  });
  assert.equal(stalePage, advanced, "a page from before the live branch advance cannot mix into the new branch snapshot");
});

test("page reducer rejects a stale branch response without changing rows or cursors", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("active", 2),
    olderCursor: "active-0",
    hasOlder: true,
    newerCursor: "active-1",
    hasNewer: false,
    branchToken: "leaf-active",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "older",
    ...rows("stale", 1),
    olderCursor: "stale-0",
    hasOlder: true,
    branchToken: "leaf-abandoned",
  });
  assert.deepEqual(result, initial);
});

test("page reducer rejects mismatched message and entry-ID arrays atomically", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("active", 2),
    olderCursor: "active-0",
    hasOlder: true,
    branchToken: "leaf-active",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "older",
    messages: [{ role: "user", content: "orphan row" }],
    entryIds: [],
    olderCursor: "orphan-cursor",
    hasOlder: true,
    branchToken: "leaf-active",
  });
  assert.deepEqual(result, initial);
});

test("replace page may atomically establish a different branch", async () => {
  const { historyRowsReducer } = await loadSubject();
  const result = historyRowsReducer({
    ...rows("old", 1),
    branchToken: "leaf-old",
  }, {
    type: "page",
    direction: "replace",
    ...rows("new", 1),
    olderCursor: "new-0",
    hasOlder: false,
    branchToken: "leaf-new",
  });
  assert.deepEqual(result.messages.map((message) => message.content), ["new0"]);
  assert.deepEqual(result.entryIds, ["new-0"]);
  assert.equal(result.branchToken, "leaf-new");
});

test("page reducer refuses availability claims without a usable directional cursor", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("active", 2),
    olderCursor: "active-0",
    hasOlder: true,
    newerCursor: "active-1",
    hasNewer: false,
    branchToken: "leaf-active",
  };
  const noOlderAddress = historyRowsReducer(initial, {
    type: "page",
    direction: "replace",
    ...rows("fresh", 1),
    olderCursor: null,
    hasOlder: true,
    newerCursor: "fresh-0",
    hasNewer: false,
    branchToken: "leaf-active",
  });
  assert.deepEqual(noOlderAddress, initial);

  const noNewerAddress = historyRowsReducer(initial, {
    type: "page",
    direction: "replace",
    ...rows("fresh", 1),
    olderCursor: "fresh-0",
    hasOlder: false,
    newerCursor: null,
    hasNewer: true,
    branchToken: "leaf-active",
  });
  assert.deepEqual(noNewerAddress, initial);
});

test("directional page updates preserve the opposite edge's valid cursor pair", async () => {
  const { historyRowsReducer } = await loadSubject();
  const initial = {
    ...rows("tail", 2),
    olderCursor: "tail-0",
    hasOlder: true,
    newerCursor: "tail-1",
    hasNewer: false,
    branchToken: "leaf-a",
  };
  const result = historyRowsReducer(initial, {
    type: "page",
    direction: "newer",
    ...rows("newer", 1),
    newerCursor: "newer-0",
    hasNewer: true,
    branchToken: "leaf-a",
  });
  assert.equal(result.olderCursor, "tail-0");
  assert.equal(result.hasOlder, true);
  assert.equal(result.newerCursor, "newer-0");
  assert.equal(result.hasNewer, true);
});
