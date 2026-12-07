import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The module graph is TypeScript with extensionless imports, so the test loads it the way the
// other lib tests do (`registry.test.mjs`).
const jiti = createJiti(import.meta.url);
const {
  sendLaterRowId,
  sendLaterRowTitle,
  sendLaterSidebarRows,
  sendLaterSessionMarks,
  sendLaterTaskIdOfRow,
} = await jiti.import("./sidebar-send-later.ts");
const { formatSendLaterCompactTime } = await jiti.import("./send-later.ts");

// The sidebar row of a Send Later prompt whose conversation is not on disk. The prompt was
// scheduled into a session pi has never prompted, so no `.jsonl` file exists, the scanner lists
// nothing, and without this row the reader's sidebar shows no trace of the send at all.

const AT = "2026-01-27T12:00:00.000Z";
const AT_MS = Date.parse(AT);

function task(overrides = {}) {
  return {
    id: "task-1",
    name: "Send later · 01-27-26- 12-00 PM · Fix the sidebar row",
    prompt: "Fix the sidebar row",
    cwd: "/repo/pi-desk",
    schedule: { kind: "once", at: AT },
    toolPreset: "read-only",
    maxDurationMin: 30,
    enabled: true,
    createdAt: "2026-01-27T09:00:00.000Z",
    updatedAt: "2026-01-27T09:00:00.000Z",
    consecutiveFailures: 0,
    nextRunAt: AT,
    lastRun: null,
    unreadRuns: 0,
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    id: "session-1",
    path: "/sessions/session-1.jsonl",
    cwd: "/repo/pi-desk",
    created: "2026-01-27T08:00:00.000Z",
    modified: "2026-01-27T08:00:00.000Z",
    messageCount: 4,
    firstMessage: "An ordinary conversation",
    ...overrides,
  };
}

test("a waiting prompt with no conversation on disk gets a row in its folder", () => {
  const [row] = sendLaterSidebarRows([task()], []);
  assert.ok(row);
  assert.equal(row.id, sendLaterRowId("task-1"));
  assert.equal(sendLaterTaskIdOfRow(row), "task-1");
  assert.equal(row.cwd, "/repo/pi-desk");
  assert.equal(row.path, "");
  assert.equal(row.transient, true, "no disk-backed action is available for a prompt, not a session");
  assert.equal(row.messageCount, 0);
  // The name the row shows is the conversation's, the label the send was named by.
  assert.equal(row.firstMessage, "Fix the sidebar row");
  assert.equal(row.modified, AT, "the row leads its project by the moment it waits for");
  assert.deepEqual(row.sendLater, { taskId: "task-1", atMs: AT_MS, paused: false, sessionId: null });
});

test("the row carries the conversation the prompt waits in, because its click opens it", () => {
  const [row] = sendLaterSidebarRows([task({ targetSessionId: "session-9" })], []);
  assert.equal(row.sendLater.sessionId, "session-9");
  // The row's own id stays namespaced: it is never a session id, so no row-level disk action,
  // prefetch, rename or delete can ever be asked of an id the server cannot resolve.
  assert.equal(row.id, sendLaterRowId("task-1"));
  assert.notEqual(row.id, "session-9");
});

test("the row carries the project fields of a conversation already listed in that folder", () => {
  const cwd = "/repo/pi-desk-worktrees-wt";
  const rows = sendLaterSidebarRows(
    [task({ cwd })],
    [session({ cwd, projectRoot: "/repo/pi-desk", projectKey: "repo-pi-desk", branch: "main", isWorktree: true })],
  );
  assert.equal(rows[0].projectRoot, "/repo/pi-desk");
  assert.equal(rows[0].projectKey, "repo-pi-desk");
  assert.equal(rows[0].isWorktree, true);
});

test("the row is only there while the prompt is genuinely waiting", () => {
  // The conversation has a file: its own row is the row.
  assert.deepEqual(sendLaterSidebarRows([task({ targetSessionId: "session-1" })], [session()]), []);
  // A run — landed, failed, skipped — means the words are in a conversation with a file.
  assert.deepEqual(sendLaterSidebarRows([task({ lastRun: { runId: "r1", status: "succeeded", sessionId: "s" } })], []), []);
  assert.deepEqual(sendLaterSidebarRows([task({ lastRun: { runId: "r1", status: "skipped" } })], []), []);
  // Not a Send Later: a cron job of the Scheduled page is not a conversation the reader is holding.
  assert.deepEqual(sendLaterSidebarRows([task({ name: "Nightly triage", schedule: { kind: "cron", expr: "0 3 * * *", timezone: "UTC" } })], []), []);
});

test("a paused prompt keeps its row and says it is paused", () => {
  const [row] = sendLaterSidebarRows([task({ enabled: false })], []);
  assert.equal(row.sendLater.paused, true);
});

test("the label falls back to the prompt's own words when the name carries none", () => {
  assert.equal(sendLaterRowTitle(task({ name: "Send later · 01-27-26- 12-00 PM" })), "Fix the sidebar row");
  assert.equal(sendLaterRowTitle(task({ name: "Renamed by hand", prompt: "   Rebuild   the index  " })), "Rebuild the index");
});

test("the row's clock counts forward to the moment, in the reader's locale", () => {
  const NOW = Date.parse("2026-01-27T09:00:00.000Z");
  assert.equal(formatSendLaterCompactTime(NOW + 25 * 60_000, "en", NOW), "25m");
  assert.equal(formatSendLaterCompactTime(NOW + 3 * 3_600_000, "en", NOW), "3h");
  assert.equal(formatSendLaterCompactTime(NOW + 2 * 86_400_000, "en", NOW), "2d");
  // The sidebar's own compact clock clamps a future moment to "now", which is why this
  // formatter exists: a row that reads as a conversation active this second is a lie.
  assert.match(formatSendLaterCompactTime(NOW + 20_000, "en", NOW), /now/i);
});

// The other half of the same rule: a Send Later whose conversation **is** listed gets a mark on its
// own row, so the schedule is visible in the tree and not only in the chat's dashed bubble.

test("a conversation holding a scheduled prompt is marked by its soonest wait", () => {
  const marks = sendLaterSessionMarks([
    task({ id: "later", targetSessionId: "session-1", schedule: { kind: "once", at: "2026-01-27T18:00:00.000Z" } }),
    task({ id: "soonest", targetSessionId: "session-1", schedule: { kind: "once", at: "2026-01-27T11:00:00.000Z" } }),
    task({ id: "elsewhere", targetSessionId: "session-2" }),
  ]);
  assert.deepEqual(marks.get("session-1"), {
    taskId: "soonest",
    atMs: Date.parse("2026-01-27T11:00:00.000Z"),
    paused: false,
    count: 2,
  });
  assert.equal(marks.get("session-2").count, 1);
});

test("a prompt that has arrived in the conversation marks nothing", () => {
  // The run's own record: the words are in the conversation, where they read as a prompt.
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1", deliveredSessionIds: ["session-1"] })]).size, 0);
  // The scheduler's frame, which lands before the task list refetches.
  const deliveries = new Map([["task-1", ["session-1"]]]);
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1" })], deliveries).size, 0);
  // A delivery into a different conversation says nothing about this one.
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1" })], new Map([["task-1", ["other"]]])).size, 1);
});

test("only a Send Later marks a row, and a paused one says it is paused", () => {
  // A cron job of the Scheduled page is not a prompt the conversation is holding.
  const cron = task({ targetSessionId: "session-1", name: "Nightly triage", schedule: { kind: "cron", expr: "0 3 * * *", timezone: "UTC" } });
  assert.equal(sendLaterSessionMarks([cron]).size, 0);
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1", enabled: false })]).get("session-1").paused, true);
});
