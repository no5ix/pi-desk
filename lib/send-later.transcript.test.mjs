import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The module graph is TypeScript with extensionless imports, so the test loads it the way the
// other lib tests do (`sidebar-send-later.test.mjs`).
const jiti = createJiti(import.meta.url);
const {
  buildSendLaterTaskInput,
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

test("Send Later does not silently grant a full tool preset", () => {
  const request = { prompt: "Review this", cwd: "/repo", atMs: Date.parse("2026-01-27T12:00:00.000Z"), sessionId: SESSION };
  const safe = buildSendLaterTaskInput(request);
  assert.equal(safe.toolPreset, "read-only");
  assert.equal(safe.acknowledgeUnattendedWrites, undefined);
  const explicit = buildSendLaterTaskInput({ ...request, toolPreset: "full", acknowledgeUnattendedWrites: true });
  assert.equal(explicit.toolPreset, "full");
  assert.equal(explicit.acknowledgeUnattendedWrites, true);
});

test("Send Later carries the conversation's actual preset, answering the write guard itself", () => {
  const request = { prompt: "Continue", cwd: "/repo", atMs: Date.parse("2026-01-27T12:00:00.000Z"), sessionId: "session-1" };
  // A session on Settings default that resolves to the full set was stored as
  // `read-only` because the caller passed no preset at all. The preset now travels
  // with the request, and the scheduler's write guard is answered for the reader's
  // own prompt even when the caller did not repeat it.
  const full = buildSendLaterTaskInput({ ...request, toolPreset: "full" });
  assert.equal(full.toolPreset, "full");
  assert.equal(full.acknowledgeUnattendedWrites, true);
  const standard = buildSendLaterTaskInput({ ...request, toolPreset: "default" });
  assert.equal(standard.toolPreset, "default");
  assert.equal(standard.acknowledgeUnattendedWrites, true);
  const chat = buildSendLaterTaskInput({ ...request, toolPreset: "none" });
  assert.equal(chat.toolPreset, "none");
  assert.equal(chat.acknowledgeUnattendedWrites, undefined, "a preset that cannot write needs no acknowledgement");
});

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

// The row that arrives **live** carries no picture bytes at all: the event stream defers an
// oversized image to a per-entry URL (`lib/deferred-message-content.ts`, `lib/agent-event-stream.ts`),
// so the delivered prompt's own row is `{ type: "image", source: { type: "url", … } }`. Reading only
// `data` made that row look picture-less, the transcript test never fired for an image-bearing
// prompt - the exact case the report is about - and the card stayed under it for the whole run.

/** The live shape of one deferred picture, as the stream hands it to the client. */
function liveImageRow(text, urlCount) {
  return {
    role: "user",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...Array.from({ length: urlCount }, (unused, index) => ({
        type: "image",
        source: {
          type: "url",
          media_type: "image/png",
          url: `/api/sessions/session-1/entries/entry-9/tool-result-image?blockIndex=${index}`,
        },
      })),
    ],
  };
}

test("a live row whose pictures were deferred to URLs is the delivery", () => {
  const row = liveImageRow("Look at this screenshot", 1);
  assert.equal(sendLaterPromptInTranscript(task(), [row]), true);
  assert.deepEqual(pendingSendLaterTasks([task()], SESSION, undefined, [row]), []);
});

test("the deferred shape still needs the words and a picture per attachment", () => {
  // The words are not the prompt's.
  assert.equal(sendLaterPromptInTranscript(task(), [liveImageRow("Something else", 1)]), false);
  // One deferred picture where the task carries two is not this prompt.
  const twoPictures = task({
    images: [
      { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
      { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAE" },
    ],
  });
  assert.equal(sendLaterPromptInTranscript(twoPictures, [liveImageRow("Look at this screenshot", 1)]), false);
  assert.equal(sendLaterPromptInTranscript(twoPictures, [liveImageRow("Look at this screenshot", 2)]), true);
});

test("a plain image block with no bytes and no url source is no picture", () => {
  const empty = { role: "user", content: [{ type: "text", text: "Look at this screenshot" }, { type: "image" }] };
  assert.equal(sendLaterPromptInTranscript(task(), [empty]), false);
});

// The repeat case. The transcript test settles "this prompt has arrived" - but the reader can
// also send the SAME sentence by hand and only then schedule it with Send Later. Matching the
// words alone retired the card of a prompt scheduled as a repeat of an earlier message the
// instant it was created, and the report named it exactly: "I sent `don't modify anything, just
// say hi to me`, the session completed, then sent the same sentence with Send Later, and it
// never showed up in the chat window". A row stamped before the task's run was scheduled
// (`lastScheduledFor`, set at creation) predates any delivery of THIS task, so it is the old
// hand-written send, not the delivery.

const CREATED = "2026-01-27T11:00:00.000Z";
const RUN_AT = "2026-01-27T12:00:00.000Z";

function datedTask(overrides = {}) {
  return task({ createdAt: CREATED, lastScheduledFor: CREATED, ...overrides });
}

function stampedRow(text, timestampMs, images = []) {
  return { ...userRow(text, images), timestamp: timestampMs };
}

test("a row stamped before the task existed is not this task's delivery", () => {
  const earlier = stampedRow("Look at this screenshot", Date.parse(CREATED) - 60_000,
    [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  const dated = datedTask();
  assert.equal(sendLaterPromptInTranscript(dated, [earlier]), false);
  assert.deepEqual(pendingSendLaterTasks([dated], SESSION, undefined, [earlier]).map((t) => t.id), ["task-1"]);
});

test("a row stamped on the task's run is the delivery and retires the card", () => {
  const delivered = stampedRow("Look at this screenshot", Date.parse(RUN_AT) + 250,
    [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  const dated = datedTask({ lastScheduledFor: RUN_AT });
  assert.equal(sendLaterPromptInTranscript(dated, [delivered]), true);
  assert.deepEqual(pendingSendLaterTasks([dated], SESSION, undefined, [delivered]), []);
});

test("a re-run moves the floor: the first delivery is history, the second retires the card", () => {
  const first = stampedRow("Look at this screenshot", Date.parse(RUN_AT),
    [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  // The run-now scheduled the task again; only rows at/after the newest schedule can be the delivery.
  const rerun = datedTask({ lastScheduledFor: "2026-01-27T13:00:00.000Z" });
  assert.equal(sendLaterPromptInTranscript(rerun, [first]), false);
  const second = stampedRow("Look at this screenshot", Date.parse("2026-01-27T13:00:01.000Z"),
    [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  assert.equal(sendLaterPromptInTranscript(rerun, [first, second]), true);
});

test("an undated task (older view) and an unstamped live row keep the words-only rule", () => {
  // Old builds name no dates: the words are all there is, so the row retires the card as before.
  assert.equal(sendLaterPromptInTranscript(task(), [stampedRow("Look at this screenshot", Date.parse(CREATED) - 60_000,
    [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }])]), true);
  // A dated task with a live row that carries no stamp: the stream handed it over mid-run, and
  // taking the arrival back would repaint the duplication the transcript test exists to stop.
  const dated = datedTask();
  const row = userRow("Look at this screenshot", [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }]);
  assert.equal(sendLaterPromptInTranscript(dated, [row]), true);
});
