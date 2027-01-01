import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { classifyScheduledRunSession, ScheduledTaskTargetRegistry } = await createJiti(import.meta.url)
  .import("./session-classification.ts");

test("a known Send Later task is classified as targeting its existing conversation", () => {
  assert.equal(classifyScheduledRunSession("send-later-1", [
    { id: "send-later-1", targetSessionId: "conversation-1" },
  ]), "targeted");
});

test("a known ordinary Scheduled task is classified as producing its own session", () => {
  assert.equal(classifyScheduledRunSession("scheduled-1", [
    { id: "scheduled-1", targetSessionId: null },
  ]), "scheduled");
});

test("an event that arrives before task metadata is known is deferred", () => {
  assert.equal(classifyScheduledRunSession("send-later-1", []), "unknown");
  assert.equal(classifyScheduledRunSession(undefined, [
    { id: "scheduled-1", targetSessionId: null },
  ]), "unknown");
});


test("the target registry classifies a run before the task list refreshes", () => {
  const registry = new ScheduledTaskTargetRegistry();
  assert.equal(registry.classify("send-later-1"), "unknown");

  // This is the immediate task_changed/create registration path.
  registry.register("send-later-1", "conversation-1");
  assert.equal(registry.classify("send-later-1"), "targeted");
  assert.equal(registry.getTargetSessionId("send-later-1"), "conversation-1");
});

test("a full task-list refresh restores task associations after a reconnect", () => {
  const registry = new ScheduledTaskTargetRegistry();
  registry.replace([
    { id: "send-later-1", targetSessionId: "conversation-1" },
    { id: "scheduled-1", targetSessionId: null },
  ]);
  assert.equal(registry.classify("send-later-1"), "targeted");
  assert.equal(registry.classify("scheduled-1"), "scheduled");

  // A reconnect starts with an empty in-memory registry; the next authoritative list
  // repopulates it without needing to have seen the original create event.
  const reconnected = new ScheduledTaskTargetRegistry();
  reconnected.replace([
    { id: "send-later-1", targetSessionId: "conversation-1" },
    { id: "scheduled-1", targetSessionId: null },
  ]);
  assert.equal(reconnected.classify("send-later-1"), "targeted");
  assert.equal(reconnected.classify("scheduled-1"), "scheduled");
});

test("a refreshed task list removes stale task metadata and reflects a changed target", () => {
  const registry = new ScheduledTaskTargetRegistry();
  registry.register("send-later-1", "conversation-1");
  registry.replace([
    { id: "send-later-1", targetSessionId: null },
  ]);
  assert.equal(registry.classify("send-later-1"), "scheduled");
  assert.equal(registry.classify("deleted-task"), "unknown");
});


test("a folder-targeted Send Later run is not classified as a hidden Scheduled output", () => {
  const registry = new ScheduledTaskTargetRegistry();
  registry.replace([
    {
      id: "send-later-folder",
      name: "Send later · Review the commits",
      schedule: { kind: "once" },
      targetSessionId: null,
    },
  ]);
  assert.equal(registry.classify("send-later-folder"), "targeted");
  assert.equal(registry.getTargetSessionId("send-later-folder"), null);
});


test("the immediate task_changed registration preserves folder-targeted Send Later classification", () => {
  const registry = new ScheduledTaskTargetRegistry();
  registry.register("send-later-folder", null, true);
  assert.equal(registry.classify("send-later-folder"), "targeted");
});
