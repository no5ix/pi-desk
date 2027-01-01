import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { classifyScheduledRunSession } = await createJiti(import.meta.url)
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
