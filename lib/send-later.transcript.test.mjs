import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The module graph is TypeScript with extensionless imports, so the test loads it the way the
// other lib tests do (`sidebar-send-later.test.mjs`).
const jiti = createJiti(import.meta.url);
const {
  pendingSendLaterTasks,
  sendLaterPromptInTranscript,
} = await jiti.import("./send-later.ts");

// A Send Later prompt arrives in the conversation on the conversation's own event stream, and the
// chat's waiting card is derived from the **Scheduled store**. Every arrival signal the store owns
// (the scheduler's frame, the task-list refetch) can be late, lost, or name a session this window
// has not adopted — and the reader then sees their prompt and its pictures twice: the delivered row
// and the dashed card under it. The conversation's own rows are the arrival that cannot be late, so
// they settle the card. This is the report "when the Send Later message was triggered, the images
// and prompt were duplicated once".

const AT = "2026-01-27T12:00:00.000Z";
const SESSION = "session-1";

function task(overrides = {}) {
  return {
    id: "task-1",
    name: "Send later · 01-27-26- 12-00 PM · Look at this screenshot",
    prompt: "Look at this screenshot",
    cwd: "/repo/pi-desk",
    schedule: { kind: "once", at: AT },
    toolPreset: "read-only",
    maxDurationMin: 30,
    enabled: false,
    targetSessionId: SESSION,
    images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }],
    deliveredSessionIds: [],
    lastRun: null,
    ...overrides,
  };
}

/** A user row as the transcript carries it: text blocks and image blocks in one content list. */
function userRow(text, images = []) {
  return {
    role: "user",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...images.map((image) => ({ type: "image", mimeType: image.mimeType, data: image.data })),
    ],
  };
}

test("a prompt the transcript already shows retires the waiting card", () => {
  const row = userRow("Look at this screenshot", [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  assert.equal(sendLaterPromptInTranscript(task(), [row]), true);
  assert.deepEqual(pendingSendLaterTasks([task()], SESSION, undefined, [row]), []);
});

test("the same words without the task's pictures is not the delivery", () => {
  // The reader typed the prompt by hand earlier; the scheduled message carries its screenshot,
  // and that is the prompt the card still stands for.
  const row = userRow("Look at this screenshot");
  assert.equal(sendLaterPromptInTranscript(task(), [row]), false);
  assert.deepEqual(pendingSendLaterTasks([task()], SESSION, undefined, [row]).map((t) => t.id), ["task-1"]);
});

test("a text-only prompt matches a plain string content row", () => {
  const textTask = task({ prompt: "Deploy the branch", images: undefined });
  assert.equal(sendLaterPromptInTranscript(textTask, [{ role: "user", content: "Deploy the branch" }]), true);
  assert.deepEqual(pendingSendLaterTasks([textTask], SESSION, undefined, [{ role: "user", content: "Deploy the branch" }]), []);
});

test("an images-only prompt retires on the pictures, not on any empty row", () => {
  const picture = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" };
  const pictureTask = task({ prompt: "", images: [picture] });
  assert.equal(sendLaterPromptInTranscript(pictureTask, [userRow("", [picture])]), true);
  // A blank row with a different picture is not this prompt.
  const other = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAE" };
  assert.equal(sendLaterPromptInTranscript(pictureTask, [userRow("", [other])]), false);
});

test("only a user row counts, and a task with nothing to match never retires", () => {
  const row = userRow("Look at this screenshot", [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  const assistant = { role: "assistant", content: [{ type: "text", text: "Look at this screenshot" }] };
  assert.equal(sendLaterPromptInTranscript(task(), [assistant]), false);
  assert.deepEqual(pendingSendLaterTasks([task()], SESSION, undefined, [assistant]).map((t) => t.id), ["task-1"]);
  // A task with neither words nor pictures says nothing about the transcript.
  assert.equal(sendLaterPromptInTranscript(task({ prompt: "", images: undefined }), [row]), false);
});

test("the transcript is the last test: the store's own arrivals still retire the card", () => {
  const row = userRow("Something else");
  const arrived = task({ deliveredSessionIds: [SESSION] });
  assert.deepEqual(pendingSendLaterTasks([arrived], SESSION, undefined, [row]), []);
  const framed = task({});
  assert.deepEqual(pendingSendLaterTasks([framed], SESSION, new Set(["task-1"]), [row]), []);
  // A task aimed at another conversation is never this conversation's card, transcript or not.
  const elsewhere = task({ targetSessionId: "session-2" });
  assert.deepEqual(pendingSendLaterTasks([elsewhere], SESSION, undefined, [row]), []);
});
