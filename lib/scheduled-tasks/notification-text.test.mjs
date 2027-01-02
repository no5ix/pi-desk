import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const { describeRunNotification, shortError } = await createJiti(import.meta.url).import("./notification-text.ts");

const t = (key) => key;
const finished = (extra) => ({ type: "run_finished", taskId: "t", taskName: "Morning review", runId: "r1", sessionId: "s1", trigger: "schedule", status: "succeeded", ...extra });

test("a successful run names the task and plays the sound", () => {
  assert.deepEqual(describeRunNotification(finished({}), t), {
    title: "scheduled.notify.succeeded", body: "Morning review", tag: "pi-scheduled:r1:end", sessionId: "s1", sound: true,
  });
});

test("a composer Send Later delivery says the task STARTS, not that it finished", () => {
  // The notice pops the moment the prompt lands in the conversation - the reply has not
  // begun, and "Scheduled task finished" over a run that is starting is the report.
  const taskName = "Send later · 1-2-27- 23:38 · Add Smooth Animation to Send Later Message Pill";
  const n = describeRunNotification(finished({ taskName }), t);
  assert.equal(n.title, "scheduled.notify.sendLaterStarts");
  assert.equal(n.body, taskName);
  assert.equal(n.sound, true, "a delivery that landed is a good run: the tone stays");
  // A cron task's succeeded run is a finished agent turn and keeps "finished".
  assert.equal(describeRunNotification(finished({ taskName: "Morning review" }), t).title, "scheduled.notify.succeeded");
  // A send-later that FAILED to deliver says failed: the start title belongs to the success.
  assert.equal(
    describeRunNotification(finished({ taskName, status: "failed", error: "boom" }), t).title,
    "scheduled.notify.failed",
  );
});

test("the starts sentence exists in every locale that has the finished one", async () => {
  // The scheduler's notice is written in the machine's language; a locale missing the key
  // shows the raw key in a macOS notification.
  const src = await readFile(new URL("../i18n/locale-plugins.ts", import.meta.url), "utf8");
  const count = (needle) => src.split(needle).length - 1;
  assert.ok(count('"scheduled.notify.succeeded"') >= 3, "the locale baseline moved");
  assert.equal(count('"scheduled.notify.sendLaterStarts"'), count('"scheduled.notify.succeeded"'));
});

test("a failed run carries the first line of the error and stays quiet", () => {
  const n = describeRunNotification(finished({ status: "failed", error: "500: upstream exploded\nstack line 2" }), t);
  assert.equal(n.title, "scheduled.notify.failed");
  assert.equal(n.body, "Morning review — 500: upstream exploded");
  assert.equal(n.sound, false);
});

test("a run that paused its task says so", () => {
  const n = describeRunNotification(finished({ status: "failed", error: "boom", autoPaused: true }), t);
  assert.match(n.body, /scheduled\.notify\.pausedNote$/);
});

test("a run that hit its time limit is reported as stopped", () => {
  const n = describeRunNotification(finished({
    status: "aborted",
    error: "Stopped after reaching the 30 minute limit",
    errorCode: "time-limit",
    errorParams: { minutes: 30 },
  }), (key, params) => (params ? `${key}${JSON.stringify(params)}` : key));
  assert.equal(n.title, "scheduled.notify.stopped");
  assert.equal(n.body, 'Morning review — scheduled.runError.timeLimit{"minutes":30}', "an error with a code is localised, not shown in English");
});

test("a run the user stopped by hand is not worth a notification", () => {
  assert.equal(describeRunNotification(finished({ status: "aborted", error: "Stopped by the user", errorCode: "stopped" }), t), null);
});

test("only a catch-up start is announced; ordinary starts and other events are not", () => {
  const started = (trigger) => ({ type: "run_started", taskId: "t", taskName: "Morning review", runId: "r1", sessionId: "s1", trigger });
  assert.equal(describeRunNotification(started("schedule"), t), null);
  assert.equal(describeRunNotification(started("manual"), t), null);
  const catchUp = describeRunNotification(started("catch-up"), t);
  assert.equal(catchUp.title, "scheduled.notify.catchUp");
  assert.equal(catchUp.sound, false);
  assert.equal(catchUp.tag, "pi-scheduled:r1:start");
  assert.equal(describeRunNotification({ type: "task_changed", taskId: "t" }, t), null);
  assert.equal(describeRunNotification({ type: "run_skipped", taskId: "t", runId: "r", skipReason: "overlap" }, t), null);
  assert.equal(describeRunNotification({ type: "scheduler_owner", owner: true }, t), null);
  assert.deepEqual(
    describeRunNotification({ type: "run_attention", taskId: "t", taskName: "Morning review", runId: "r1", sessionId: "s1" }, t),
    { title: "scheduled.notify.attention", body: "Morning review", tag: "pi-scheduled:r1:attention", sessionId: "s1", sound: false },
  );
});

test("a long error is cut, and a run without a session still notifies", () => {
  assert.equal(shortError("x".repeat(300)).length, 140);
  assert.ok(shortError("x".repeat(300)).endsWith("…"));
  assert.equal(shortError(undefined), "");
  assert.equal(shortError("\n\n  real line\nother"), "real line");
  const n = describeRunNotification(finished({ sessionId: undefined, status: "failed", error: "no session" }), t);
  assert.equal("sessionId" in n, false);
});
