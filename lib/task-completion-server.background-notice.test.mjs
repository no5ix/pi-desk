import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The announcement gate for a finished run whose conversation still has work outstanding:
// the direct background-task registry read behind the cached running count, and the composer
// queue that starts the next run within moments.
//
// The bug these tests pin (session 01a282a4, 2026-12-17): the build ran as a background task
// the model had started from inside a codemode script, the running index had been zeroed by
// a late lease answer, the tool event said only "codemode", and the run ended at 13:35:20 —
// and the app said "the task ended" on every channel while the build still ran. The gate
// read a cache alone; the cache said nothing. The gate now asks the registry directly
// (bounded), and a run that ends with prompts queued is not an end at all.
const {
  announceRunEnd,
  flushHeldCompletion,
  noteComposerWorkPending,
  noteConversationRunSettled,
  quietTick,
  resetCompletionAnnouncements,
} = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./task-completion-server.ts");

const ENDED = Date.parse("2026-01-27T08:14:51.000Z");
const STARTED = ENDED - (1 * 60 + 49) * 1000;

function harness({
  freshCount = async () => 0,
  running = () => 0,
  observed = () => false,
  now = () => ENDED + 500,
} = {}) {
  const push = [];
  const ntfy = [];
  const local = [];
  const env = {
    now,
    notifyPush: async (sessionId, event, sessionName) => { push.push({ sessionId, event, sessionName }); },
    publishNtfy: async (message) => { ntfy.push(message); return { sent: true, status: "sent" }; },
    raiseLocal: async (options) => { local.push(options); return true; },
    localSettings: () => ({ enabled: true, locale: "en" }),
    lastRun: async () => null,
    sessionTitle: async () => null,
    backgroundTasksRunning: running,
    backgroundTasksObserved: observed,
    backgroundTasksFreshCount: freshCount,
    runWokeByBackgroundTask: () => false,
  };
  return { env, push, ntfy, local };
}

function finished(overrides = {}) {
  return {
    sessionId: "s-1",
    sessionName: "Fix the parser",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    ...overrides,
  };
}

test.beforeEach(() => resetCompletionAnnouncements());

test("the direct registry read outranks a running index that says nothing runs", async () => {
  const { env, push } = harness({ freshCount: async () => 1 });
  const outcome = await announceRunEnd(finished(), env);
  assert.equal(outcome.skipped, "background-tasks", "a task the registry names running is not the run's end");
  assert.equal(push.length, 0, "no channel speaks while a task runs");
});

test("a run that ends with prompts queued in the composer tray is not announced", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd(finished({ composerWorkPending: true }), env);
  assert.equal(outcome.skipped, "background-tasks", "the tray's claim starts the next run: this is not the job's end");
  assert.equal(push.length + ntfy.length + local.length, 0);
});

test("the quiet window announces once the queue drains and the read answers zero", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd(finished({ composerWorkPending: true }), env);
  assert.equal(outcome.skipped, "background-tasks");

  // The reader deletes the queued prompt (a claim would start a run, and a run cancels the
  // window on its own): the mark moves with the queue, and the quiet window is armed from
  // this moment.
  noteComposerWorkPending("s-1", false);
  const settled = await quietTick("s-1", env);
  assert.equal(settled?.skipped, undefined, "with nothing running and nothing queued, the kept notice is due");
  assert.equal(push.length, 1);
  assert.equal(ntfy.length, 1);
  assert.equal(local.length, 1);
});

test("the run-end checkpoint keeps a held notice waiting while a queued prompt waits", async () => {
  const { env, push } = harness();
  await announceRunEnd(finished({ composerWorkPending: true }), env);
  const settled = await noteConversationRunSettled("s-1", {
    startedAt: STARTED,
    endedAt: ENDED + 1_000,
    composerWorkPending: true,
  }, env);
  assert.equal(settled, null, "the next run has not started yet: the notice is not due");
  assert.equal(push.length, 0);
});

test("the run-end checkpoint re-reads the registry before releasing a held notice", async () => {
  const { env, push } = harness({ freshCount: async () => 1 });
  await announceRunEnd(finished(), env);
  const settled = await noteConversationRunSettled("s-1", {
    startedAt: STARTED,
    endedAt: ENDED + 1_000,
  }, env);
  assert.equal(settled, null, "the registry says a task is running now: the cached zero does not release the notice");
  assert.equal(push.length, 0);
});

test("a run with nothing running, nothing observed and nothing queued announces at once", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd(finished(), env);
  assert.equal(outcome.skipped, undefined);
  assert.equal(push.length, 1);
  assert.equal(ntfy.length, 1);
  assert.equal(local.length, 1);
});

// The report from session 01a2842b (2026-12-17): "after the session completed, the notification
// didn't pop out". The kept notice died with the conversation's bridge: the wrapper — page
// release, idle sweep, memory valve — was destroyed, `releaseBackgroundTasksBridge` called
// `releaseConversationCompletion`, and the sentence the user was owed went with it (twice: once
// at the reload, once when the supervisor-revived wrapper idled out with no page). The bridge
// release now **speaks** the kept notice when nothing of the conversation runs anymore — the
// announcement ledger stops a double send.
test("the bridge release speaks the kept notice — the last run of a conversation is announced", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd(finished({ backgroundWorkStarted: true, composerWorkPending: true }), env);
  assert.equal(outcome.skipped, "background-tasks");

  await flushHeldCompletion("s-1");

  assert.equal(push.length, 1, "the kept sentence goes to the phone push");
  assert.equal(ntfy.length, 1, "and to ntfy");
  assert.equal(local.length, 1, "and to the Mac");
});

test("the bridge release says nothing while tasks of the conversation are still running", async () => {
  const { env, push, ntfy, local } = harness({ freshCount: async () => 1 });
  const outcome = await announceRunEnd(finished({ backgroundWorkStarted: true, composerWorkPending: true }), env);
  assert.equal(outcome.skipped, "background-tasks");

  await flushHeldCompletion("s-1");

  assert.equal(push.length + ntfy.length + local.length, 0,
    "a job still running is not the conversation's end — the settlement paths own that notice");
});

test("a bridge release with no kept notice is silent", async () => {
  const { push } = harness();
  await flushHeldCompletion("s-none");
  assert.equal(push.length, 0);
});
