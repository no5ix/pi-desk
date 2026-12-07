import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { orderChatFamilies, toggleId } = await jiti.import("./chat-groups.ts");

const family = (id, modified) => ({ root: { id }, subagents: [], latestModified: modified });

test("pinned chats come first, and each half is ordered by recency", () => {
  const families = [
    family("old", "2026-09-01T00:00:00Z"),
    family("new", "2026-10-19T00:00:00Z"),
    family("pinned-old", "2026-08-01T00:00:00Z"),
    family("pinned-new", "2026-10-01T00:00:00Z"),
  ];
  const ordered = orderChatFamilies(families, { pinnedIds: new Set(["pinned-old", "pinned-new"]) });
  assert.deepEqual(ordered.map((f) => f.root.id), ["pinned-new", "pinned-old", "new", "old"]);
  // The input is left alone.
  assert.deepEqual(families.map((f) => f.root.id), ["old", "new", "pinned-old", "pinned-new"]);
});

test("without pins the order is plain recency", () => {
  const ordered = orderChatFamilies([family("a", "2026-01-01T00:00:00Z"), family("b", "2026-02-01T00:00:00Z")], { pinnedIds: new Set() });
  assert.deepEqual(ordered.map((f) => f.root.id), ["b", "a"]);
});

test("toggleId returns a new set and flips membership", () => {
  const base = new Set(["a"]);
  assert.deepEqual([...toggleId(base, "b")], ["a", "b"]);
  assert.deepEqual([...toggleId(base, "a")], []);
  assert.deepEqual([...base], ["a"]);
});

test("pinnedFirst puts pinned items first and keeps each part's order (S2)", async () => {
  const { pinnedFirst } = await import("./chat-groups.ts");
  assert.deepEqual(pinnedFirst(["a", "b", "c", "d"], (item) => item === "c" || item === "a"), ["a", "c", "b", "d"]);
  assert.deepEqual(pinnedFirst([], () => true), []);
});

const marks = (pinned, unread, running, sendLater = []) => ({
  isPinned: (item) => pinned.includes(item),
  isUnread: (item) => unread.includes(item),
  isRunning: (item) => running.includes(item),
  isSendLater: (item) => sendLater.includes(item),
});

test("previewTier: pins lead, then live work, then a row holding a scheduled prompt, then an unread answer, then the completed rows", async () => {
  const { previewTier, PREVIEW_TIER_PINNED, PREVIEW_TIER_RUNNING, PREVIEW_TIER_SEND_LATER, PREVIEW_TIER_UNREAD, PREVIEW_TIER_PLAIN } = await import("./chat-groups.ts");
  const p = marks(
    ["pin"],
    ["unread", "unread-running", "waiting", "waiting-running"],
    ["running", "unread-running", "waiting-running"],
    ["waiting", "waiting-running"],
  );
  assert.equal(previewTier("pin", p), PREVIEW_TIER_PINNED);
  assert.equal(previewTier("running", p), PREVIEW_TIER_RUNNING);
  assert.equal(previewTier("unread-running", p), PREVIEW_TIER_RUNNING, "a running row has nothing to read yet, so it is live work, not a result");
  assert.equal(previewTier("waiting-running", p), PREVIEW_TIER_RUNNING, "live work leads a prompt that has not fired yet");
  assert.equal(previewTier("waiting", p), PREVIEW_TIER_SEND_LATER, "a conversation holding a Send Later prompt is not a completed session");
  assert.equal(previewTier("unread", p), PREVIEW_TIER_UNREAD, "a finished row with unread output is an answer waiting");
  assert.equal(previewTier("plain", p), PREVIEW_TIER_PLAIN);
});

test("previewTier without the scheduled-prompt signal leaves that tier unused", async () => {
  const { previewTier, PREVIEW_TIER_RUNNING, PREVIEW_TIER_UNREAD } = await import("./chat-groups.ts");
  const noSendLater = { isPinned: () => false, isUnread: (item) => item === "unread", isRunning: (item) => item === "running" };
  assert.equal(previewTier("running", noSendLater), PREVIEW_TIER_RUNNING);
  assert.equal(previewTier("unread", noSendLater), PREVIEW_TIER_UNREAD);
});

test("previewOrder: pins, running rows, rows holding a scheduled prompt, unread answers, then the rest in their order", async () => {
  const { previewOrder } = await import("./chat-groups.ts");
  const items = ["new-plain", "run-a", "pin-old", "unread-b", "unread-run", "unread-a", "run-b", "wait-a", "old-plain"];
  assert.deepEqual(
    previewOrder(
      items,
      marks(["pin-old"], ["unread-a", "unread-b", "unread-run", "wait-a"], ["run-a", "run-b", "unread-run"], ["wait-a"]),
    ),
    ["pin-old", "run-a", "unread-run", "run-b", "wait-a", "unread-b", "unread-a", "new-plain", "old-plain"],
    "a plain row active a minute ago never moves above live work, nor above a prompt waiting for its moment",
  );
  assert.deepEqual(previewOrder([], marks([], [], [])), []);
  assert.deepEqual(previewOrder(["a", "b"], marks([], ["a", "b"], [])), ["a", "b"], "one tier keeps the given order");
  // The input array is left alone.
  assert.deepEqual(items[0], "new-plain");
});

test("previewRowIsAlwaysVisible is the same rule as the order, so the window cannot bury a tier", async () => {
  const { previewRowIsAlwaysVisible, previewTier, PREVIEW_TIER_PLAIN } = await import("./chat-groups.ts");
  const p = marks(["pin"], ["unread"], ["running"]);
  for (const item of ["pin", "unread", "running", "plain", "other"]) {
    assert.equal(
      previewRowIsAlwaysVisible(item, p),
      previewTier(item, p) < PREVIEW_TIER_PLAIN,
      `${item} answers the same way in the order and in the window`,
    );
  }
  assert.deepEqual(["pin", "unread", "running", "plain"].filter((item) => previewRowIsAlwaysVisible(item, p)), ["pin", "unread", "running"]);
});

test("familyHasUnreadSession and familyHasRunningSession cover the chat itself and the runs under it", async () => {
  const { familyHasRunningSession, familyHasUnreadSession } = await import("./chat-groups.ts");
  const family = { root: { id: "chat" }, subagents: [{ id: "run" }] };
  assert.ok(familyHasRunningSession(family, new Set(["chat"])));
  assert.ok(familyHasRunningSession(family, new Set(["run"])));
  assert.ok(!familyHasRunningSession(family, new Set(["other"])));
  assert.ok(!familyHasRunningSession(family, undefined), "no live set at all means nothing is running");
  assert.ok(familyHasUnreadSession(family, new Set(["chat"])));
  assert.ok(familyHasUnreadSession(family, new Set(["run"])));
  assert.ok(!familyHasUnreadSession(family, new Set(["other"])));
  assert.ok(!familyHasUnreadSession(family, undefined));
});

test("orderChatFamilies leads with pins, then the running chats, then the chats holding a scheduled prompt", async () => {
  const { orderChatFamilies } = await import("./chat-groups.ts");
  const families = [
    family("old", "2026-09-01T00:00:00Z"),
    family("running", "2026-10-19T00:00:00Z"),
    family("unread-old", "2026-08-20T00:00:00Z"),
    family("pinned", "2026-07-01T00:00:00Z"),
    family("unread-new", "2026-10-05T00:00:00Z"),
    family("plain", "2026-10-01T00:00:00Z"),
  ];
  assert.deepEqual(
    orderChatFamilies(families, {
      pinnedIds: new Set(["pinned"]),
      unreadIds: new Set(["unread-new", "unread-old", "running"]),
      runningIds: new Set(["running"]),
    }).map((f) => f.root.id),
    ["pinned", "running", "unread-new", "unread-old", "plain", "old"],
    "the running chat's own unread mark keeps it in the running tier, and live work leads an unread answer",
  );
  assert.deepEqual(
    orderChatFamilies(families, {
      pinnedIds: new Set(["pinned"]),
      unreadIds: new Set(["unread-new", "unread-old", "plain"]),
      runningIds: new Set(["running"]),
      sendLaterIds: new Set(["unread-old"]),
    }).map((f) => f.root.id),
    ["pinned", "running", "unread-old", "unread-new", "plain", "old"],
    "the chat holding the scheduled prompt leaves the completed rows, under the live one",
  );
  // No unread or running sets at all keeps the old pins-then-recency order.
  assert.deepEqual(
    orderChatFamilies(families, { pinnedIds: new Set(["pinned"]) }).map((f) => f.root.id),
    ["pinned", "running", "unread-new", "plain", "old", "unread-old"],
  );
});

test("familyHasSendLaterSession covers the row that is a send, the chat itself and the runs under it", async () => {
  const { familyHasSendLaterSession } = await import("./chat-groups.ts");
  const family = { root: { id: "chat" }, subagents: [{ id: "run" }] };
  assert.ok(familyHasSendLaterSession(family, new Set(["chat"])));
  assert.ok(familyHasSendLaterSession(family, new Set(["run"])));
  assert.ok(!familyHasSendLaterSession(family, new Set(["other"])));
  assert.ok(!familyHasSendLaterSession(family, undefined), "no marks at all means nothing waits");
  // The synthetic row for a send whose conversation has no file marks itself.
  const synthetic = { root: { id: "send-later:task-1", sendLater: { taskId: "task-1", atMs: 1, paused: false } }, subagents: [] };
  assert.ok(familyHasSendLaterSession(synthetic, new Set()));
});
