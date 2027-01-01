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
  titleSendLaterSessions,
} = await jiti.import("./sidebar-send-later.ts");
const { formatSendLaterCompactTime } = await jiti.import("./send-later.ts");

// The sidebar row of a Send Later prompt whose conversation has no row of its own: a
// Scheduled-page send names no conversation, and a conversation's file can be gone. Without
// this row the reader's sidebar shows no trace of the send at all. (pi writes the session file
// when a conversation is created, so a new-session Send Later's target is listed from the
// moment the send is accepted — its row is titled by `titleSendLaterSessions`, tested below.)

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

test("the row leaves the tick the run starts, from the live frames — not the debounced list", () => {
  // The list's `lastRun` arrives only on the store's refetch, while the conversation's own row
  // appears the moment the run starts. In between, the synthetic row beside it reads as a
  // duplicated session, so the frames answer: a run in flight retires the row.
  assert.deepEqual(
    sendLaterSidebarRows([task()], [], { runningTaskIds: new Set(["task-1"]) }),
    [],
    "the prompt's run is in flight — its conversation is starting, the row is the duplicate",
  );
  // And an arrival: the `run_started` frame recorded the session the prompt reached (the
  // conversation a targeted run sends into, the session the Scheduled page's run mints).
  assert.deepEqual(
    sendLaterSidebarRows([task({ targetSessionId: "session-9" })], [], { deliveries: new Map([["task-1", ["session-9"]]]) }),
    [],
    "the words have arrived — the conversation's row is where they read",
  );
  // Frames about other tasks leave a genuine wait standing.
  const rows = sendLaterSidebarRows([task()], [], {
    runningTaskIds: new Set(["task-2"]),
    deliveries: new Map([["task-2", ["session-9"]]]),
  });
  assert.equal(rows.length, 1, "this send is still genuinely waiting");
  // A paused task keeps its row with both signals empty: the reader sees the wait there.
  const [paused] = sendLaterSidebarRows([task({ enabled: false })], [], { runningTaskIds: new Set(), deliveries: new Map() });
  assert.equal(paused.sendLater.paused, true);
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

test("a completed prompt stops marking the conversation, but a running prompt keeps its title", () => {
  // The completed run's own record: the transcript now names the conversation.
  assert.equal(sendLaterSessionMarks([task({
    targetSessionId: "session-1",
    deliveredSessionIds: ["session-1"],
    lastRun: { runId: "r1", status: "succeeded", sessionId: "session-1" },
  })]).size, 0);

  // The run_started frame arrives before the task-list refresh. Keep the established title
  // during that interval, and while the refreshed task says the run is still in progress.
  const deliveries = new Map([["task-1", ["session-1"]]]);
  const frameOnly = sendLaterSessionMarks([task({ targetSessionId: "session-1" })], deliveries);
  assert.equal(frameOnly.size, 1);
  const runningTask = task({
    targetSessionId: "session-1",
    lastRun: { runId: "r1", status: "running", sessionId: "session-1" },
  });
  const runningMarks = sendLaterSessionMarks([runningTask], deliveries);
  assert.equal(runningMarks.size, 1);
  const empty = session({ messageCount: 0, firstMessage: "(no messages)" });
  assert.equal(
    titleSendLaterSessions([empty], [runningTask], runningMarks)[0].firstMessage,
    sendLaterRowTitle(runningTask),
    "the original session keeps its Send Later title until the prompt settles",
  );

  // A delivery into a different conversation says nothing about this one.
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1" })], new Map([["task-1", ["other"]]])).size, 1);
});

test("only a Send Later marks a row, and a paused one says it is paused", () => {
  // A cron job of the Scheduled page is not a prompt the conversation is holding.
  const cron = task({ targetSessionId: "session-1", name: "Nightly triage", schedule: { kind: "cron", expr: "0 3 * * *", timezone: "UTC" } });
  assert.equal(sendLaterSessionMarks([cron]).size, 0);
  assert.equal(sendLaterSessionMarks([task({ targetSessionId: "session-1", enabled: false })]).get("session-1").paused, true);
});

// The scanned row of a conversation that is HOLDING a Send Later prompt. pi writes the session
// file the moment the conversation is created — header and settings, no prompt — so the scan of
// a conversation made for a new-session Send Later lists an empty `(no messages)` row while the
// prompt is still waiting in the task. The row is named by the send, on the task's own label
// rule (titleSendLaterSessions), so the sidebar reads the same from the scheduling page, from a
// click on the row, and from a fresh web page.

test("the row of an empty conversation holding a Send Later prompt is named by the send", () => {
  const empty = session({ messageCount: 0, firstMessage: "(no messages)" });
  const t = task({ targetSessionId: "session-1" });
  const marks = new Map([["session-1", { taskId: "task-1", atMs: AT_MS, paused: false, count: 1 }]]);
  const rows = titleSendLaterSessions([empty], [t], marks);
  assert.equal(rows[0].firstMessage, sendLaterRowTitle(t), "the scanned row takes the send's own label");
  assert.equal(rows[0].firstMessage, "Fix the sidebar row");
  assert.equal(rows[0].id, "session-1", "the row stays the real conversation, not the synthetic id");
  assert.equal(empty.firstMessage, "(no messages)", "the scanned row is not mutated");
});

test("titling leaves named, answered and run-recorded conversations alone", () => {
  const named = session({ id: "s-named", name: "My chat", messageCount: 0, firstMessage: "(no messages)" });
  const answered = session({ id: "s-answered", messageCount: 2, firstMessage: "The delivered prompt" });
  const ran = session({ id: "s-ran", messageCount: 0, firstMessage: "(no messages)" });
  const other = session({ id: "s-other", messageCount: 0, firstMessage: "(no messages)" });
  const sessions = [named, answered, ran, other];
  const tasks = [
    task({ id: "task-1", targetSessionId: "s-named" }),
    task({ id: "task-2", targetSessionId: "s-answered" }),
    task({ id: "task-3", targetSessionId: "s-ran", lastRun: { at: AT, ok: false } }),
  ];
  const marks = new Map([
    ["s-named", { taskId: "task-1", atMs: AT_MS, paused: false, count: 1 }],
    ["s-answered", { taskId: "task-2", atMs: AT_MS, paused: false, count: 1 }],
    ["s-ran", { taskId: "task-3", atMs: AT_MS, paused: false, count: 1 }],
  ]);
  const rows = titleSendLaterSessions(sessions, tasks, marks);
  assert.deepEqual(rows, sessions, "a row that can name itself is left exactly as the scan made it");
});

test("no marks means the scan is returned untouched", () => {
  const sessions = [session({ messageCount: 0, firstMessage: "(no messages)" })];
  assert.equal(titleSendLaterSessions(sessions, [], new Map()), sessions, "identity: no copy on a quiet sidebar");
});
