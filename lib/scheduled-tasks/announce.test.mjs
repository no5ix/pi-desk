import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const announce = await jiti.import("./announce.ts");
const store = await jiti.import("./store.ts");
const { describeRunNotification } = await jiti.import("./notification-text.ts");

const ID = "00000000-0000-4000-8000-000000000001";
const RUN = "00000000-0000-4000-8000-0000000000a1";

/**
 * The scheduled run's notice, on the server.
 *
 * The run that fires with the web server closed has no page to notice it, so the announcement *is*
 * the feature. These tests pin the three things that make it trustworthy: exactly one owner claims a
 * run (across processes and across a restart), the sentence arrives in the machine's language (there
 * is no page to ask), and every channel says what it did - including the ones that are off.
 */

function tempAgentDir(t) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-desk-announce-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  return agentDir;
}

function runRecord(agentDir, runId = RUN, status = "succeeded") {
  store.appendRun({
    runId,
    taskId: ID,
    trigger: "scheduled",
    startedAt: "2026-10-07T09:00:00Z",
    endedAt: "2026-10-07T09:01:00Z",
    status,
    sessionId: "session-1",
  }, agentDir);
  return runId;
}

function finishedEvent(status = "succeeded") {
  return {
    type: "run_finished",
    taskId: ID,
    taskName: "Nightly sweep",
    runId: RUN,
    sessionId: "session-1",
    status,
    durationMs: 61_000,
    ...(status === "failed" ? { error: "the model refused" } : {}),
  };
}

test("one owner claims a finished run, and the second is refused", (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  assert.equal(announce.claimScheduledNotice(finishedEvent(), { agentDir }), true);
  assert.equal(announce.claimScheduledNotice(finishedEvent(), { agentDir }), false);
});

test("a slot that was skipped, a run that started, and a task rename claim no notice", (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  // No notice wanted: no claim, and no marker written (a marker for a run nobody is told about would
  // silence a later announcer that has something to say).
  assert.equal(announce.claimScheduledNotice({ type: "run_started", taskId: ID, taskName: "n", runId: RUN, trigger: "scheduled" }, { agentDir }), false);
  assert.equal(announce.claimScheduledNotice({ type: "run_skipped", taskId: ID, taskName: "n", runId: RUN, reason: "disabled" }, { agentDir }), false);
  assert.equal(announce.claimScheduledNotice({ type: "task_changed", taskId: ID }, { agentDir }), false);
  assert.equal(announce.claimScheduledNotice({ type: "run_finished", taskId: ID, taskName: "n", runId: RUN, status: "skipped" }, { agentDir }), false);
});

test("the claim survives a restart of the process that made it", (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  assert.equal(announce.claimScheduledNotice(finishedEvent(), { agentDir }), true);
  // Nothing links the two calls but the marker file on disk - which is the point: the second call is
  // the new owner, in a new process, on the same store.
  assert.equal(announce.claimScheduledNotice(finishedEvent(), { agentDir }), false);
  assert.equal(readdirSync(join(agentDir, "scheduled-tasks", "notices")).length, 1);
});

test("the delivered notice names the channels, and an off channel says so", async (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  const payloadForLocales = [];
  const delivered = await announce.deliverScheduledNotice(finishedEvent(), {
    agentDir,
    now: () => new Date("2026-10-07T09:02:00Z"),
    push: (payloadFor) => {
      payloadForLocales.push(payloadFor("en"), payloadFor("zh-CN"));
      return Promise.resolve({ attempted: true, sent: 2, subscriptions: 2 });
    },
    ntfy: () => Promise.resolve({ attempted: false, sent: 0, status: "disabled" }),
    localSettings: () => ({ enabled: false, onlyWhenUnfocused: false, locale: "en" }),
    log: () => undefined,
  });
  assert.equal(delivered.claimed, true);
  assert.equal(delivered.push.sent, 2);
  assert.equal(delivered.ntfy.status, "disabled", "a channel that is off is reported as off, not hidden");
  assert.equal(delivered.local, false);

  // The push payload is the run's news, with the tag every channel shares so one device folds the
  // notices into one, and a URL that opens the run's conversation.
  const [en, zh] = payloadForLocales;
  const enTitle = announce.serverTranslate("en")("scheduled.notify.succeeded");
  const zhTitle = announce.serverTranslate("zh-CN")("scheduled.notify.succeeded");
  assert.equal(en.title, enTitle);
  assert.equal(en.body, "Nightly sweep");
  assert.equal(en.tag, `pi-scheduled:${RUN}:end`);
  assert.equal(en.url, "/?session=session-1");
  assert.equal(zh.title, zhTitle, "each subscriber's locale, not the installation's");
  assert.notEqual(zh.title, enTitle);

  // The claim marker is the claim; the run record's copy is for the run's row.
  assert.equal(store.getRun(ID, RUN, agentDir).notifiedAt, new Date("2026-10-07T09:02:00Z").toISOString());
});

test("a retry resumes only channels that have not completed", async (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  let pushAttempts = 0;
  let ntfyAttempts = 0;
  const first = await announce.announceScheduledTaskEvent(finishedEvent(), {
    agentDir,
    push: async () => { pushAttempts += 1; throw new Error("temporary push outage"); },
    ntfy: async () => { ntfyAttempts += 1; return { attempted: false, sent: 0, status: "disabled" }; },
    localSettings: () => ({ enabled: false, onlyWhenUnfocused: false, locale: "en" }),
    log: () => undefined,
  });
  assert.equal(first.complete, false);
  assert.equal(store.getRun(ID, RUN, agentDir).notifiedAt, undefined);
  assert.equal(store.getRun(ID, RUN, agentDir).notifiedChannels.ntfy, true, "the successful channel is durable");

  const second = await announce.announceScheduledTaskEvent(finishedEvent(), {
    agentDir,
    push: async () => { pushAttempts += 1; return { attempted: true, sent: 1, subscriptions: 1 }; },
    ntfy: async () => { ntfyAttempts += 1; throw new Error("must not retry a completed channel"); },
    localSettings: () => ({ enabled: false, onlyWhenUnfocused: false, locale: "en" }),
    log: () => undefined,
  });
  assert.equal(second.complete, true);
  assert.equal(ntfyAttempts, 1, "ntfy is not sent twice after its outbox state is committed");
  assert.equal(pushAttempts, 4, "push receives three bounded attempts, then one retry");
  assert.ok(store.getRun(ID, RUN, agentDir).notifiedAt);
});

test("the Mac's notification is raised only when the installation turned it on", async (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir, RUN, "failed");
  const raised = [];
  const delivered = await announce.deliverScheduledNotice(finishedEvent("failed"), {
    agentDir,
    push: () => Promise.resolve({ attempted: false, sent: 0 }),
    ntfy: () => Promise.resolve({ attempted: false, sent: 0, status: "disabled" }),
    local: (options) => { raised.push(options); return Promise.resolve(true); },
    localSettings: () => ({ enabled: true, onlyWhenUnfocused: true, locale: "en" }),
    log: () => undefined,
  });
  assert.equal(delivered.local, true);
  assert.equal(raised.length, 1);
  assert.equal(raised[0].silent, true, "a failed run is not the completion chime");
  assert.match(raised[0].body, /the model refused/, "the failure's first line travels with the notice");
});

test("the sentence is the machine's language, and an unknown locale falls back to English", () => {
  const en = announce.serverTranslate("en");
  const zh = announce.serverTranslate("zh-CN");
  assert.equal(announce.serverTranslate("nonsense")("scheduled.notify.succeeded"), en("scheduled.notify.succeeded"));
  assert.equal(announce.serverTranslate("nonsense")("no.such.key"), "no.such.key");
  const failed = { type: "run_finished", taskId: ID, taskName: "Nightly sweep", runId: RUN, status: "failed", durationMs: 1, error: "the model refused" };
  assert.equal(describeRunNotification(failed, en).title, en("scheduled.notify.failed"));
  assert.match(describeRunNotification(failed, en).body, /the model refused/);
  assert.equal(describeRunNotification(failed, zh).title, zh("scheduled.notify.failed"));
});

test("the attention notice names the task that is waiting", () => {
  const event = {
    type: "run_attention",
    taskId: ID,
    taskName: "Nightly sweep",
    runId: RUN,
    sessionId: "session-1",
    reason: "extension-dialog",
  };
  const notification = describeRunNotification(event, announce.serverTranslate("en"));
  assert.equal(notification.body, "Nightly sweep");
  assert.equal(notification.tag, `pi-scheduled:${RUN}:attention`);
  assert.equal(notification.sound, false);
});

test("the notice claim markers stay bounded", (t) => {
  const agentDir = tempAgentDir(t);
  for (let i = 0; i < 520; i += 1) {
    const runId = `aaaa${i.toString(16).padStart(4, "0")}-0000-4000-8000-000000000000`;
    runRecord(agentDir, runId, "succeeded");
    announce.claimScheduledNotice(
      { type: "run_finished", taskId: ID, taskName: "bulk", runId, status: "succeeded", durationMs: 1 },
      { agentDir },
    );
  }
  const markers = readdirSync(join(agentDir, "scheduled-tasks", "notices"));
  assert.ok(markers.length <= 501, `the claim markers stayed bounded (${String(markers.length)})`);
});

test("a push store the sandbox blocks is settled once, named, and never replayed", async (t) => {
  const agentDir = tempAgentDir(t);
  runRecord(agentDir);
  let pushAttempts = 0;
  const lines = [];
  const first = await announce.announceScheduledTaskEvent(finishedEvent(), {
    agentDir,
    push: async () => {
      pushAttempts += 1;
      throw Object.assign(
        new Error("EPERM: operation not permitted, open '/Users/x/.pi/agent/.web-push.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp'"),
        { code: "EPERM" },
      );
    },
    ntfy: async () => ({ attempted: false, sent: 0, status: "disabled" }),
    localSettings: () => ({ enabled: false, onlyWhenUnfocused: false, locale: "en" }),
    log: (line) => lines.push(line),
  });
  assert.equal(pushAttempts, 3, "the bounded retry tries, then the block is terminal");
  assert.equal(first.complete, true, "a blocked store is settled, not replayed by the 60-second timer forever");
  assert.equal(first.push, null, "nothing was delivered");
  assert.equal(store.getRun(ID, RUN, agentDir).notifiedChannels.push, true, "the channel is settled in the run's record");
  assert.ok(lines.some((l) => l.includes("the scheduled push is blocked") && l.includes("not retried")));
  const audit = lines.find((l) => l.includes("scheduled notice"));
  assert.ok(audit?.includes("push blocked"), audit);
});

test("a transient send failure stays retryable while store-errno codes are terminal", () => {
  assert.equal(announce.isTerminalStoreWrite(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })), true);
  assert.equal(announce.isTerminalStoreWrite(Object.assign(new Error("EACCES: denied"), { code: "EACCES" })), true);
  assert.equal(announce.isTerminalStoreWrite(Object.assign(new Error("EROFS: read-only"), { code: "EROFS" })), true);
  assert.equal(announce.isTerminalStoreWrite(Object.assign(new Error("socket ETIMEDOUT"), { code: "ETIMEDOUT" })), false);
  assert.equal(announce.isTerminalStoreWrite(new Error("temporary push outage")), false);
  assert.equal(announce.isTerminalStoreWrite(undefined), false);
});
