import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The server's own announcement of a finished run: the phone push, the ntfy message and the
// Mac's Notification Center row, sent by the process that owns the run so they arrive with
// no browser page open. One announcement per run, none for a run this process is only
// catching up on, none for a run the user stopped, and none that cannot speak the format:
// the title is the session's name — the live name, or the first prompt the sidebar titles
// the row with — and the content is the run's one sentence, so a run with no span, or a
// session with no name and no prompt at all, stays silent.
const {
  ATTENTION_COOLDOWN_MS,
  COMPLETION_NOTICE_COOLDOWN_MS,
  CONVERSATION_QUIET_MS,
  DEFERRED_NOTICE_MAX_WAIT_MS,
  announceAttention,
  announceRunEnd,
  flushHeldCompletion,
  noteBackgroundTasksSettled,
  noteConversationRunStart,
  noteConversationRunSettled,
  quietTick,
  releaseConversationCompletion,
  resetCompletionAnnouncements,
  runAnnounceKey,
} = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./task-completion-server.ts");

const ENDED = Date.parse("2026-01-27T08:14:51.000Z");
const STARTED = ENDED - (1 * 60 + 49) * 1000;

function harness({ enabled = true, locale = "en", now = ENDED + 500, lastRun = null, sessionTitle = null, overrides = {} } = {}) {
  const push = [];
  const ntfy = [];
  const local = [];
  const titles = [];
  const env = {
    now: () => now,
    notifyPush: async (sessionId, event, sessionName) => { push.push({ sessionId, event, sessionName }); },
    publishNtfy: async (message) => { ntfy.push(message); return { sent: true, status: "sent" }; },
    raiseLocal: async (options) => { local.push(options); return true; },
    localSettings: () => ({ enabled, locale }),
    lastRun: async () => lastRun,
    sessionTitle: async (sessionId) => {
      titles.push(sessionId);
      return sessionTitle;
    },
    ...overrides,
  };
  return { env, push, ntfy, local, titles };
}

test.beforeEach(() => resetCompletionAnnouncements());

test("a finished run is announced on every channel that needs no page", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Fix the parser", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);

  assert.equal(outcome.skipped, undefined);
  assert.deepEqual(outcome.sent, { push: true, ntfy: true, local: true });
  assert.equal(push.length, 1);
  assert.deepEqual(push[0].event, { kind: "complete", startedAt: STARTED, endedAt: ENDED });
  assert.equal(push[0].sessionName, "Fix the parser", "the live session's name travels, so no file scan is needed");

  // One sentence, three channels: the phone, the topic and Notification Center agree.
  assert.equal(ntfy.length, 1);
  assert.equal(local.length, 1);
  for (const message of [ntfy[0], local[0]]) {
    assert.equal(message.title, "Fix the parser");
    assert.match(message.body, /^The task lasted 0h1m49s, started at \d\d:\d\d:\d\d, and ended at \d\d:\d\d:\d\d\. This notification pops up at \d\d:\d\d:\d\d\.$/);
  }
  assert.ok(ntfy[0].priority >= 4, "a finished task is the message the user is waiting for");
});

test("the ntfy message and the Mac's row speak the app's language", async () => {
  const { env, ntfy, local } = harness({ locale: "zh-CN" });
  await announceRunEnd({ sessionId: "s-1", sessionName: "修复解析器", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);
  assert.match(ntfy[0].body, /^任务历时 0h1m49s，开始于 \d\d:\d\d:\d\d，结束于 \d\d:\d\d:\d\d。此通知在 \d\d:\d\d:\d\d 弹出。$/);
  assert.match(local[0].body, /^任务历时/);
});

test("a run the user stopped announces nothing", async () => {
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "aborted", startedAt: STARTED, endedAt: ENDED } }, env);
  assert.equal(outcome.skipped, "aborted");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0]);
});

test("a run that failed says nothing out loud", async () => {
  const { env, push, ntfy, local } = harness();
  const failed = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "failed", error: "429 rate limited", startedAt: STARTED, endedAt: ENDED } },
    env,
  );
  // The sentence a failure would carry is the provider's own text (a 400 from an offline
  // proxy, a quota, a test fixture), and the user asked not to be shown it: the failure is
  // in the chat and in the session file, and no channel gets a copy.
  assert.equal(failed.skipped, "failed");
  assert.deepEqual(failed.sent, { push: false, ntfy: false, local: false });
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0]);

  // The skip is per run, not per session: the run that finishes is announced as usual.
  const done = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } },
    env,
  );
  assert.equal(done.skipped, undefined);
  assert.equal(push.length, 1);
  assert.match(ntfy[0].body, /The task lasted/);
});

test("one run is announced once, whatever path settles it", async () => {
  const { env, push, ntfy, local } = harness();
  const request = { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } };
  assert.equal((await announceRunEnd(request, env)).skipped, undefined);
  // agent_settled, then the prompt promise, then a wrapper re-created mid-run: one run.
  assert.equal((await announceRunEnd(request, env)).skipped, "announced");
  assert.equal((await announceRunEnd(request, env)).skipped, "announced");
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);

  // The next run of the same session is a new task.
  const next = { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED, endedAt: ENDED + 60_000 } };
  assert.equal((await announceRunEnd(next, env)).skipped, undefined);
  assert.equal(push.length, 2);
});

test("a run this process is only catching up on says nothing", async () => {
  const longAgo = ENDED - 20 * 60_000;
  const { env, push, ntfy, local } = harness();
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: longAgo - 60_000, endedAt: longAgo } }, env);
  assert.equal(outcome.skipped, "stale");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "a wrapper restored mid-run, or a restart settling a run that ended while this process was away, is not news");
});

test("a run with no span says nothing: the format needs the run's numbers", async () => {
  const { env, push, ntfy, local } = harness();
  const request = { sessionId: "s-1", sessionName: "From the phone", outcome: { status: "done" } };
  assert.equal((await announceRunEnd(request, env)).skipped, "no-span");
  assert.deepEqual((await announceRunEnd(request, env)).skipped, "no-span");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "no channel is sent the short \"Task finished.\": a notification that cannot name its span cannot say which task ended");
});

test("a run this process has no numbers for takes them from the session file", async () => {
  // A queued prompt, a wrapper restored mid-run, a run started from a phone: the server
  // knows it ended, and the session file knows how long it took.
  const { env, ntfy, local } = harness({ lastRun: { startedAt: STARTED, endedAt: ENDED } });
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "From the phone", outcome: { status: "done" } }, env);
  assert.match(ntfy[0].body, /^The task lasted 0h1m49s, started at /);
  assert.match(local[0].body, /^The task lasted 0h1m49s, started at /);
  assert.equal(outcome.key, `s-1|complete|${STARTED}|${ENDED}`, "the run's key is its real span, so a second path cannot repeat it");
});

test("a span read from the file that is older than the window is a catch-up, not news", async () => {
  const longAgo = ENDED - 20 * 60_000;
  const { env, push, ntfy } = harness({ lastRun: { startedAt: longAgo - 60_000, endedAt: longAgo } });
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done" } }, env);
  assert.equal(outcome.skipped, "stale");
  assert.deepEqual([push.length, ntfy.length], [0, 0]);
});

test("a session file that cannot be read leaves the run unannounced, and is not an error", async () => {
  // The file is the only source of the span for a run this process did not time. Without
  // it there is no sentence, so the run is silent; the failed read must not throw, and it
  // must not be reported as a send failure.
  const { env, ntfy, push } = harness({ overrides: { lastRun: async () => { throw new Error("the file is gone"); } } });
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done" } }, env);
  assert.equal(outcome.skipped, "no-span");
  assert.deepEqual([push.length, ntfy.length], [0, 0]);
});

test("the Mac's row is the installation's switch; the push and the topic are not gated by it", async () => {
  const { env, push, ntfy, local } = harness({ enabled: false });
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);
  assert.deepEqual(outcome.sent, { push: true, ntfy: true, local: false });
  assert.equal(local.length, 0);
  assert.equal(push.length + ntfy.length, 2);
});

test("a channel that fails is reported, not thrown", async () => {
  const { env, push } = harness({
    overrides: {
      notifyPush: async () => { throw new Error("Apple rejected the VAPID subject"); },
      publishNtfy: async () => { throw new Error("ntfy is unreachable"); },
      raiseLocal: async () => { throw new Error("osascript is gone"); },
    },
  });
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);
  assert.deepEqual(outcome.sent, { push: false, ntfy: false, local: false });
  assert.equal(push.length, 0);
});

test("the key is the run: a span is its fingerprint, the clock stands in when there is none", () => {
  const withSpan = runAnnounceKey("s-1", "complete", { status: "done", startedAt: STARTED, endedAt: ENDED }, ENDED);
  assert.equal(withSpan, runAnnounceKey("s-1", "complete", { status: "done", startedAt: STARTED, endedAt: ENDED }, ENDED + 1000));
  assert.notEqual(withSpan, runAnnounceKey("s-2", "complete", { status: "done", startedAt: STARTED, endedAt: ENDED }, ENDED));
  assert.notEqual(withSpan, runAnnounceKey("s-1", "failed", { status: "failed", startedAt: STARTED, endedAt: ENDED }, ENDED));

  const noSpanA = runAnnounceKey("s-1", "complete", { status: "done" }, ENDED);
  const noSpanB = runAnnounceKey("s-1", "complete", { status: "done" }, ENDED + 5_000);
  assert.equal(noSpanA, noSpanB, "two paths settling the same run a few seconds apart share one key");
  assert.notEqual(noSpanA, runAnnounceKey("s-1", "complete", { status: "done" }, ENDED + 60_000));
});

test("a dialog pushes once, and a session is not buzzed twice in ten minutes", async () => {
  const { env, push } = harness();
  const first = await announceAttention({ sessionId: "s-1", sessionName: "Work", prompt: "Trust this MCP server?", requestId: "req-1" }, env);
  assert.equal(first.skipped, undefined);
  assert.equal(push.length, 1);
  assert.equal(push[0].event.kind, "attention");
  assert.equal(push[0].event.detail, "Trust this MCP server?");

  // The same dialog replayed to a reconnecting page: no second push.
  assert.equal((await announceAttention({ sessionId: "s-1", sessionName: "Work", prompt: "Trust this MCP server?", requestId: "req-1" }, env)).skipped, "announced");
  assert.equal(push.length, 1);

  // A different dialog in the same session, inside the cooldown: no buzz.
  assert.equal((await announceAttention({ sessionId: "s-1", sessionName: "Work", prompt: "Pick one", requestId: "req-2" }, env)).skipped, "cooldown");
  assert.equal(push.length, 1, "this is the buzz people hear with no task running");

  // Past the cooldown, a session waiting again is worth saying again.
  const later = harness({ now: ENDED + ATTENTION_COOLDOWN_MS + 1000 });
  assert.equal((await announceAttention({ sessionId: "s-1", sessionName: "Work", prompt: "Pick one", requestId: "req-3" }, later.env)).skipped, undefined);
  assert.equal(later.push.length, 1);

  // A different session is not silenced by this one.
  const other = harness();
  assert.equal((await announceAttention({ sessionId: "s-2", sessionName: "Other", prompt: "Pick one", requestId: "req-4" }, other.env)).skipped, undefined);
  assert.equal(other.push.length, 1);
});

test("a caller that overrides parts keeps the parts it did not name", async () => {
  // The real callers pass no env at all. A caller that fakes the sending (a test, a caller
  // with its own clock) must not lose the clock or the sentence building.
  const sent = [];
  const outcome = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } },
    {
      now: () => ENDED + 500,
      notifyPush: async () => { sent.push("push"); },
      publishNtfy: async () => { sent.push("ntfy"); return { sent: true, status: "sent" }; },
      raiseLocal: async () => { sent.push("local"); return true; },
    },
  );
  assert.deepEqual(sent, ["push", "ntfy", "local"]);
  assert.deepEqual(outcome.sent, { push: true, ntfy: true, local: true });
  assert.match(outcome.body, /The task lasted/, "the sentence is built by the real payload builder");
});

test("an unnamed session is titled by its first prompt, the sidebar's own rule", async () => {
  // A session nobody renamed, with "name sessions automatically" off, is still a finished
  // task the user wants to hear about. The sidebar row says "don't modify anything, …", so
  // the phone, the topic and Notification Center say the same.
  const { env, push, ntfy, local, titles } = harness({ sessionTitle: "don't modify anything, just say hi to me." });
  const outcome = await announceRunEnd({
    sessionId: "s-1",
    sessionName: null,
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
  }, env);

  assert.equal(outcome.skipped, undefined, "a session with no live name is not a reason for silence");
  assert.deepEqual(titles, ["s-1"], "the file's first prompt is asked for, once");
  for (const message of [ntfy[0], local[0]]) {
    assert.equal(message.title, "don't modify anything, just say hi to me.");
    assert.match(message.body, /^The task lasted 0h1m49s, started at /);
  }
  assert.equal(push[0].sessionName, "don't modify anything, just say hi to me.", "the phone's title matches");
});

test("the live session's name wins, and the file is not read for a title", async () => {
  const { env, ntfy, titles } = harness({ sessionTitle: "the first prompt" });
  await announceRunEnd({
    sessionId: "s-1",
    sessionName: "  Fix the parser  ",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
  }, env);

  assert.equal(ntfy[0].title, "Fix the parser", "the user's own name, trimmed");
  assert.deepEqual(titles, [], "a named session never asks its own file");
});

test("a title read that fails stays silent: a broken read never becomes a fallback title", async () => {
  const attempted = [];
  const { env, push, local } = harness({
    overrides: {
      sessionTitle: async (sessionId) => {
        attempted.push(sessionId);
        throw new Error("session file unreadable");
      },
    },
  });
  const outcome = await announceRunEnd({
    sessionId: "s-2",
    sessionName: null,
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
  }, env);

  assert.equal(outcome.skipped, "unnamed");
  assert.deepEqual(attempted, ["s-2"], "the read was attempted, and its failure was swallowed");
  assert.deepEqual([push.length, local.length], [0, 0]);
});

test("a session that opened with a screenshot announces its finished run", async () => {
  // The real default readers, not a stub: the announcer resolves the session's path and titles
  // the run with its first prompt, and that prompt's JSONL line carries the screenshot's base64
  // (hundreds of KB). A reader that opens a fixed window of the file cuts that line in half,
  // the title comes back null, and the run announces nothing on any channel — which is the
  // report "four tasks were running, one finished, and nothing popped".
  const dir = await mkdtemp(join(tmpdir(), "pi-web-announce-screenshot-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const sessionId = "0f100000-0000-7000-8000-000000000001";
    const fixtureCwd = "/tmp/pi-web-announce-screenshot-fixture";
    const sessionDir = join(dir, "sessions", `--${fixtureCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    await mkdir(sessionDir, { recursive: true });
    const endedAt = Date.now() - 1_000;
    const startedAt = endedAt - 90_000;
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date(startedAt).toISOString(), cwd: fixtureCwd }),
      JSON.stringify({
        type: "message", id: "m1", parentId: null, timestamp: new Date(startedAt).toISOString(),
        message: {
          role: "user",
          content: [
            { type: "text", text: "fix the agents panel\nsubagent   highlight, text, alignment" },
            { type: "image", data: "A".repeat(400 * 1024) },
          ],
        },
      }),
    ];
    await writeFile(join(sessionDir, `2026-01-27T08:00:00.000Z_${sessionId}.jsonl`), lines.join("\n") + "\n");

    // No harness: only the senders and the clock are fake. The session-path lookup, the
    // first-prompt title and the last-run span go through the announcer's own default readers.
    const ntfy = [];
    const local = [];
    const outcome = await announceRunEnd({
      sessionId,
      sessionName: null,
      outcome: { status: "done", startedAt, endedAt },
    }, {
      now: () => endedAt + 500,
      notifyPush: async () => undefined,
      publishNtfy: async (message) => { ntfy.push(message); return { sent: true, status: "sent" }; },
      raiseLocal: async (options) => { local.push(options); return true; },
      localSettings: () => ({ enabled: true, locale: "en" }),
    });

    assert.equal(outcome.skipped, undefined, "the screenshot in the first prompt is no reason for silence");
    assert.equal(ntfy[0].title, "fix the agents panel subagent highlight, text, alignment");
    assert.equal(local[0].title, ntfy[0].title, "Notification Center reads the row's own title");
    assert.match(ntfy[0].body, /^The task lasted 0h1m30s, started at /);
  } finally {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("an untitled session says nothing: the title is the session's name", async () => {
  for (const sessionName of [null, undefined, "   "]) {
    resetCompletionAnnouncements();
    const { env, push, ntfy, local } = harness();
    const outcome = await announceRunEnd({ sessionId: "s-1", sessionName, outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);
    assert.equal(outcome.skipped, "unnamed", `${JSON.stringify(sessionName)}: no name and no prompt, no notification`);
    assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
      "no channel gets a \"Session complete\" row that cannot say which task it is");
  }
  // The run that gets a name is announced as usual, and the unnamed one did not spend the key.
  const named = harness();
  const outcome = await announceRunEnd({ sessionId: "s-1", sessionName: "Fix the parser", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, named.env);
  assert.equal(outcome.skipped, undefined);
  assert.equal(named.ntfy[0].title, "Fix the parser");
});

test("a finished background task pops no notification: the conversation's end is announced, once, on every channel", async () => {
  // The shape the user reported: the prompt started three shell tasks and answered in fifteen
  // seconds while the tasks ran for two minutes. The old code said "The task lasted 0h2m24s" the
  // moment the last task settled, and the conversation's own end said it again 12 seconds later —
  // two rows in Notification Center, and the Safari push of the second arrived under the same tag
  // as the first, quietly. A finished task is news the card tells. The conversation finishing is
  // the notification, and it is the only one.
  let running = 1;
  const { env, push, ntfy, local } = harness({ overrides: { backgroundTasksRunning: () => running } });
  const first = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Three tasks", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  );
  assert.equal(first.skipped, "background-tasks");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "the run that only started the work says nothing about a task that has not finished");

  // The last task settles, and the bridge reports it. Nothing is said: the task manager is about to
  // ask the agent for a turn about the result, and that turn's end is the end of the job.
  running = 0;
  const settled = ENDED + 2 * 60_000;
  noteBackgroundTasksSettled("s-1", settled);
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "a finished background task pops no notification at all");

  // The turn that task woke ends. That is the conversation going quiet, and the notice the user is
  // owed is said: the kept run's start, this run's end — the whole job in one sentence, on the
  // phone, the topic, and this Mac, all at once.
  const wakeEnd = settled + 12_000;
  const outcome = await noteConversationRunSettled("s-1", { startedAt: settled + 1_000, endedAt: wakeEnd }, env);
  assert.equal(outcome?.skipped, undefined);
  assert.deepEqual(push[0].event, { kind: "complete", startedAt: STARTED, endedAt: wakeEnd },
    "one sentence about the whole job: the prompt's start, the conversation's end");
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1], "push, ntfy and the Mac's row, once");

  // The rest of the wake-up burst has nothing left to spend: the notice was said.
  const after = await noteConversationRunSettled("s-1", { startedAt: wakeEnd + 1_000, endedAt: wakeEnd + 5_000 }, env);
  assert.equal(after, null, "the next turn the task manager woke has no notice of its own");
  assert.equal(push.length, 1, "one notification for one job");
});

test("a conversation with no turn to wake is announced when it goes quiet", async () => {
  // `notifyOnCompletion: false`, or a task started by an extension that wakes nothing: the last
  // task settles and no run follows, so the quiet window is the only thing that can say the notice.
  let running = 1;
  const { env, push, ntfy, local } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "One task", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  running = 0;
  const settled = ENDED + 60_000;
  noteBackgroundTasksSettled("s-1", settled);
  assert.equal(push.length, 0, "the settlement itself is not an announcement");
  const outcome = await quietTick("s-1", env);
  assert.equal(outcome?.skipped, undefined, "the conversation is quiet, so the notice is due");
  assert.deepEqual(push[0].event, { kind: "complete", startedAt: STARTED, endedAt: settled });
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);
});

test("the quiet window says nothing while the conversation works, and the cap follows the same running signal", async () => {
  let running = 1;
  const { env, push } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  assert.equal(await quietTick("s-1", env), null, "a task of this conversation is running: it is not over");
  assert.equal(push.length, 0);

  // A run of this conversation starting disarms the window; its end is the announcement.
  noteBackgroundTasksSettled("s-1", ENDED + 1_000);

  // At the cap the tasks are still running. The Tasks page marks this session Running while a
  // task is in flight, and the user's rule is one signal: no notification while the page reads
  // Running ("when a session is still running or just waiting for a background task, the
  // notification would pop out"). The cap is not a license to speak a job that is visibly going on.
  const capTime = ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 1_000;
  const cap = harness({ now: capTime, overrides: { backgroundTasksRunning: () => running } });
  assert.equal(await quietTick("s-1", cap.env), null,
    "the cap never speaks while the Tasks page marks the session Running");
  assert.equal(cap.push.length, 0, "no notification pops out while the session waits on its background task");

  // The task settles — the same signal flip that moves the row to Recent — and the kept notice
  // is said. At the cap's clock the sentence ends now, so it is news when it lands.
  running = 0;
  noteBackgroundTasksSettled("s-1", capTime + 5_000);
  const settledTick = harness({ now: capTime + 15_000, overrides: { backgroundTasksRunning: () => 0 } });
  const outcome = await quietTick("s-1", settledTick.env);
  assert.equal(outcome?.skipped, undefined, "with the tasks settled the kept notice is due");
  assert.deepEqual(settledTick.push[0].event, { kind: "complete", startedAt: STARTED, endedAt: capTime + 15_000 },
    "said at the settlement: the kept run's start, and a fresh end");
});

test("the turn a finished task woke says nothing when nothing of the user's is waiting on it", async () => {
  const { env, push, ntfy, local } = harness({ overrides: { runWokeByBackgroundTask: () => true, backgroundTasksObserved: () => false } });
  const outcome = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED, endedAt: ENDED + 12_000 }, requestedAt: STARTED },
    env,
  );
  assert.equal(outcome.skipped, "machine-woken");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "the card is where a finished task is read: no desktop row, no push, no ntfy");
});

test("a notice kept for a conversation that ended is dropped", async () => {
  let running = 1;
  const { env } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  releaseConversationCompletion("s-1");
  running = 0;
  noteBackgroundTasksSettled("s-1", ENDED + 1_000);
  const later = harness({ now: ENDED + 1_000, overrides: { backgroundTasksRunning: () => 0 } });
  assert.equal(await quietTick("s-1", later.env), null, "a released conversation has nobody to notify");
  assert.equal(await noteConversationRunSettled("s-1", { endedAt: ENDED + 2_000 }, later.env), null);
  assert.equal(later.push.length, 0);
});

test("a run that starts during the asynchronous task-count check prevents an early notification", async () => {
  let resolveFresh;
  const freshCount = new Promise((resolve) => { resolveFresh = resolve; });
  const { env, push, ntfy, local } = harness({
    overrides: { backgroundTasksFreshCount: () => freshCount },
  });
  const pending = announceRunEnd({
    sessionId: "s-race",
    sessionName: "Queued continuation",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    requestedAt: STARTED,
  }, env);

  // announceRunEnd is awaiting the fresh count. The queued continuation starts before it answers.
  noteConversationRunStart("s-race");
  resolveFresh(0);
  const result = await pending;

  assert.equal(result.skipped, "session-running");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "the previous run must not notify while its continuation is active");

  // When that continuation settles, the held notice is delivered once.
  const settled = await noteConversationRunSettled("s-race", {
    startedAt: ENDED + 1_000,
    endedAt: ENDED + 5_000,
  }, env);
  assert.equal(settled?.skipped, undefined);
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);
});

test("a run that starts during notification preparation re-holds the notice", async () => {
  let resolveTitle;
  const titleRead = new Promise((resolve) => { resolveTitle = resolve; });
  const { env, push, ntfy, local } = harness({
    overrides: { sessionTitle: () => titleRead },
  });
  const pending = announceRunEnd({
    sessionId: "s-title-race",
    sessionName: null,
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    requestedAt: STARTED,
  }, env);

  // The task count check is immediate; the title lookup is the remaining async gap before send.
  await Promise.resolve();
  await Promise.resolve();
  noteConversationRunStart("s-title-race");
  resolveTitle("A task that is still running");
  const result = await pending;

  assert.equal(result.skipped, "session-running");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0]);

  const settled = await noteConversationRunSettled("s-title-race", {
    startedAt: ENDED + 1_000,
    endedAt: ENDED + 5_000,
  }, env);
  assert.equal(settled?.skipped, undefined);
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);
});

test("multiple SDK runs from one user request share one task-level notification", async () => {
  const { env, push, ntfy, local } = harness();
  const first = await announceRunEnd({
    sessionId: "s-task",
    sessionName: "One logical task",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    requestedAt: STARTED,
  }, env);
  assert.equal(first.skipped, undefined);

  const continuation = await announceRunEnd({
    sessionId: "s-task",
    sessionName: "One logical task",
    outcome: { status: "done", startedAt: ENDED + 1_000, endedAt: ENDED + 8_000 },
    requestedAt: STARTED,
  }, env);
  assert.equal(continuation.skipped, "announced");
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);

  // A genuinely new request in the same session remains independently announceable.
  const nextTask = await announceRunEnd({
    sessionId: "s-task",
    sessionName: "One logical task",
    outcome: { status: "done", startedAt: ENDED + 9_000, endedAt: ENDED + 15_000 },
    requestedAt: ENDED + 9_000,
  }, env);
  assert.equal(nextTask.skipped, undefined);
  assert.deepEqual([push.length, ntfy.length, local.length], [2, 2, 2]);
});

test("the push channel reports what the push service answered", async () => {
  // Three silences that used to be one: nobody subscribed, and every device refused. `sent.push`
  // claims the truth, and the server's log names the endpoints, so "Safari never buzzed" is a line
  // in the log and not a theory.
  const refused = harness({
    overrides: {
      notifyPush: async () => ({
        attempted: 2, sent: 0, pruned: 0,
        failures: [{ endpoint: "https://web.push.apple.com/QAAAA", statusCode: 403 }],
      }),
    },
  });
  const outcome = await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    refused.env,
  );
  assert.equal(outcome.sent.push, false, "no device took the message, so the push channel did not answer");
  assert.equal(outcome.sent.ntfy, true, "the other channels are their own news");

  const nobody = harness({ overrides: { notifyPush: async () => ({ attempted: 0, sent: 0, pruned: 0, failures: [] }) } });
  const second = await announceRunEnd(
    { sessionId: "s-2", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    nobody.env,
  );
  assert.equal(second.sent.push, false, "no subscription is not a delivered notification");
});

test("the quiet window is a real timer, and a run of the conversation disarms it", async () => {
  // The timers are the part a fake clock never exercises. A conversation that goes quiet is
  // announced by the window itself; one that starts a run is announced by that run, not the timer.
  const quietMs = CONVERSATION_QUIET_MS;
  assert.ok(quietMs > 0 && quietMs < 60_000, "the window is short enough to be the app's latency, long enough to catch the turn a task wakes");
  let running = 1;
  const { env, push } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  running = 0;
  noteBackgroundTasksSettled("s-1", Date.now());
  assert.equal(push.length, 0, "the window has not closed yet");
  await new Promise((resolve) => setTimeout(resolve, quietMs + 300));
  assert.equal(push.length, 1, "the quiet window closed on a conversation with nothing running: the notice is said");
});

test("one notice per session per window, where background work is producing the runs", async () => {
  // The task manager settles a run per finished task; the user asked once. A conversation the
  // extensions have background work for is announced by the quiet window, so that is the path the
  // burst travels, and the window is what keeps it to one notice.
  const overrides = { backgroundTasksObserved: () => true };
  const first = harness({ overrides });
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, first.env)).skipped, "background-tasks",
    "a conversation with background work is never announced on the moment its answer lands");
  assert.equal((await quietTick("s-1", first.env))?.skipped, undefined);
  assert.equal(first.push.length, 1);
  // A queued prompt in the same session finishes a moment later. The task the user is waiting for
  // has been announced; a second row of the same sentence about the same session is noise.
  const second = harness({ now: ENDED + 5_000, overrides });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED, endedAt: ENDED + 5_000 } },
    second.env,
  )).skipped, "background-tasks");
  assert.equal((await quietTick("s-1", second.env))?.skipped, "cooldown");
  assert.equal(second.push.length, 0);
  // Past the window the session is owed its notice again.
  const later = harness({ now: ENDED + COMPLETION_NOTICE_COOLDOWN_MS + 1_000, overrides });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED + 6_000, endedAt: ENDED + COMPLETION_NOTICE_COOLDOWN_MS + 1_000 } },
    later.env,
  )).skipped, "background-tasks");
  assert.equal((await quietTick("s-1", later.env))?.skipped, undefined);
  assert.equal(later.push.length, 1);
});

test("a prompt sent after a notice is a new job and announces inside the cooldown", async () => {
  // The cooldown belongs to the burst one job's finished tasks wake — turns whose request
  // predates the notice. A prompt the reader sends **after** the notice is a new job, and
  // swallowing it is the report "a task that finished right after the last one said nothing
  // on any channel"; the per-run key already keeps one run to one notice.
  const overrides = { backgroundTasksObserved: () => true };
  const first = harness({ overrides });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED - 1_000 },
    first.env,
  )).skipped, "background-tasks");
  assert.equal((await quietTick("s-1", first.env))?.skipped, undefined);
  assert.equal(first.push.length, 1);

  // A fresh prompt at ENDED+1s, its run settled at ENDED+6s: the quiet window announces it.
  const second = harness({ now: ENDED + 6_000, overrides });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED + 1_500, endedAt: ENDED + 6_000 }, requestedAt: ENDED + 1_000 },
    second.env,
  )).skipped, "background-tasks");
  assert.equal((await quietTick("s-1", second.env))?.skipped, undefined, "the new job is announced, not swallowed by the cooldown");
  assert.equal(second.push.length, 1);

  // A run of the OLD job (its request predates the notice) is suppressed by the
  // task-level idempotency key before the broader session cooldown is considered.
  const wake = harness({ now: ENDED + 12_000, overrides });
  assert.equal((await announceRunEnd(
    { sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: ENDED + 6_000, endedAt: ENDED + 12_000 }, requestedAt: STARTED - 1_000 },
    wake.env,
  )).skipped, "background-tasks");
  assert.equal((await quietTick("s-1", wake.env))?.skipped, "announced");
  assert.equal(wake.push.length, 0);
});

test("a replayed settle of an announced run is suppressed; the session's next finished run is not", async () => {
  // A reconnect replays the settle of a run the ledger already booked: same session, same
  // span, same key — history is never news twice. The next run has its own span, so the
  // replay proves nothing about it: that one announces.
  const a = harness();
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, a.env)).skipped, undefined);
  const replay = harness({ now: ENDED + 2_000 });
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, replay.env)).skipped, "announced");
  assert.equal(replay.push.length, 0);
  const next = harness({ now: ENDED + 4_000 });
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: ENDED + 1_000, endedAt: ENDED + 4_000 } }, next.env)).skipped, undefined);
  assert.equal(next.push.length, 1);
});

test("another session's notice is not this session's cooldown", async () => {
  const a = harness();
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, a.env)).skipped, undefined);
  const b = harness({ overrides: { backgroundTasksRunning: () => 0 } });
  assert.equal((await announceRunEnd({ sessionId: "s-2", sessionName: "Two", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, b.env)).skipped, undefined);
  assert.equal(b.push.length, 1);
});

test("a session with no background work is owed a notice for every finished task", async () => {
  // The cooldown is for the burst a task manager produces, not a rule about sessions: two prompts
  // in a row, with no background tasks, are two finished tasks and both are news.
  const a = harness();
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, a.env)).skipped, undefined);
  const b = harness({ now: ENDED + 3_000 });
  assert.equal((await announceRunEnd({ sessionId: "s-1", sessionName: "One", outcome: { status: "done", startedAt: ENDED, endedAt: ENDED + 3_000 } }, b.env)).skipped, undefined);
  assert.equal(b.push.length, 1);
});

test("a re-armed quiet window keeps the channels of the run it is holding", async () => {
  // The bridge's timers carry no channels of their own. The kept notice must keep the ones its
  // conversation's run chose, or a re-arm (a task still running when the window closed) sends the
  // user's notification through this process's real push, ntfy and Notification Center.
  let running = 1;
  const { env, push, ntfy, local } = harness({ overrides: { backgroundTasksRunning: () => running } });
  const request = {
    sessionId: "s-1",
    sessionName: "Work",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    requestedAt: STARTED,
  };
  assert.equal((await announceRunEnd(request, env)).skipped, "background-tasks");
  assert.equal(await quietTick("s-1", env), null, "a task is still running: the window re-arms and says nothing");
  running = 0;
  const outcome = await quietTick("s-1");
  assert.equal(outcome?.skipped, undefined, "the notice is said when the window closes on a quiet conversation");
  assert.equal(push.length, 1, "the push goes to the channel the conversation chose, not to this process's real one");
  assert.equal(ntfy.length, 1);
  assert.equal(local.length, 1);
});

// The conversation header's supervisor dot (`components/TopbarSupervisorSwitch.tsx`) is the
// conversation's own switch, kept in `lib/session-ui-state.ts` and read through the env. Off
// means the app supervises nothing for this conversation — but a finished run still
// announces on every channel: the switch governs supervision, never the news that a
// session the reader asked for has finished. Only a dialog push stays behind the switch,
// and nothing is booked for it, so switching it back on is not punished by a cooldown
// for a notice that was never sent.

test("the conversation's supervisor switch never mutes a finished run, only a dialog push", async () => {
  const request = {
    sessionId: "s-1",
    sessionName: "Work",
    outcome: { status: "done", startedAt: STARTED, endedAt: ENDED },
    requestedAt: STARTED,
  };
  const { env, push, ntfy, local } = harness({ overrides: { supervisorEnabled: () => false } });

  const outcome = await announceRunEnd(request, env);
  assert.equal(outcome.skipped, undefined, "a finished run announces even with the supervisor off");
  assert.equal(push.length, 1);
  assert.equal(ntfy.length, 1);
  assert.equal(local.length, 1);

  const attention = await announceAttention(
    { sessionId: "s-1", sessionName: "Work", prompt: "Trust this MCP server?", requestId: "req-1" },
    env,
  );
  assert.equal(attention.skipped, "supervisor-off");
  assert.equal(push.length, 1, "a dialog of a muted conversation pushes no \u201cwaiting for you\u201d");

  // The quiet conversation is not the whole app: a second conversation with its supervisor on
  // (the absence of a record) is announced as always.
  const other = harness();
  assert.equal((await announceRunEnd({ ...request, sessionId: "s-2" }, other.env)).skipped, undefined);
  assert.equal(other.push.length, 1);

  // Nothing was booked for the muted dialog push, so the reader who switches it back on is
  // not standing behind a cooldown for a notice they never received.
  const back = harness();
  assert.equal(
    (await announceAttention({ sessionId: "s-1", sessionName: "Work", prompt: "Pick one", requestId: "req-2" }, back.env)).skipped,
    undefined,
  );
});

test("a supervisor state this process cannot read is read as on", async () => {
  const source = await readFile(new URL("./task-completion-server.ts", import.meta.url), "utf8");
  const reader = source.match(/supervisorEnabled: \(sessionId\) => \{[\s\S]*?\n  \},/);
  assert.ok(reader, "the env's default supervisor reader is a named function body");
  assert.match(reader[0], /conversationSupervisorEnabled\(readSessionUiState\(\), sessionId\)/);
  assert.match(reader[0], /catch/, "a state file that will not open is no reason for silence");
  assert.match(reader[0], /return true;/, "the default is on, so an unreadable state never mutes a conversation");
});

test("the announcement's summary samples the failures and names the devices the send budget left out", async () => {
  // The audit rule is that every refused endpoint is named, and `lib/web-push.ts` does that with one
  // warn line per device. The summary repeated all of them verbatim: at 34 subscriptions that is a
  // 2.5 KB warn per finished run, and the run's one line stopped being readable. A device the batch
  // never reached is named as that, because "the network is down" and "Apple refused this key" are
  // different news and the reader acts on them differently.
  const failures = Array.from({ length: 28 }, (_unused, index) => ({
    endpoint: `https://push.example.com/device-${String(index).padStart(2, "0")}`,
  }));
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(" ")); };
  try {
    const { env } = harness({
      overrides: {
        notifyPush: async () => ({ attempted: 34, sent: 0, pruned: 0, skipped: 6, failures }),
      },
    });
    await announceRunEnd({ sessionId: "s-1", sessionName: "Work", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } }, env);
  } finally {
    console.warn = originalWarn;
  }

  const line = warns.find((entry) => entry.includes("finished run in s-1"));
  assert.ok(line, `the failed channel is warned: ${JSON.stringify(warns)}`);
  assert.ok(line.includes("push 0/34 devices"), line);
  assert.ok(line.includes("and 22 more, each named in its own line above"), line);
  assert.ok(line.includes("6 not asked (the 45s send budget ran out)"), line);
  assert.ok(line.length < 900, `the summary stays a line, not a device list (${String(line.length)} chars): ${line}`);
});

test("the Mac's silence names its reason: the summary carries osascript's complaint", async () => {
  const lines = [];
  const originalWarn = console.warn;
  const originalInfo = console.info;
  console.warn = (...args) => lines.push(args.join(" "));
  console.info = (...args) => lines.push(args.join(" "));
  try {
    const { env } = harness({
      overrides: { raiseLocal: async () => ({ raised: false, detail: "User was denied interaction" }) },
    });
    const outcome = await announceRunEnd(
      { sessionId: "s-mac-detail", sessionName: "Fix the parser", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } },
      env,
    );
    assert.equal(outcome.sent.local, false, "the channel says it raised nothing");
    assert.ok(
      lines.some((line) => line.includes("mac not raised (User was denied interaction)")),
      `the summary names why Notification Center stayed empty: ${JSON.stringify(lines)}`,
    );
  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }
});

test("the summary names the subscriptions the batch dropped, and the failures that carried a socket code", async () => {
  const lines = [];
  const originalWarn = console.warn;
  const originalInfo = console.info;
  console.warn = (...args) => lines.push(args.join(" "));
  console.info = (...args) => lines.push(args.join(" "));
  try {
    const { env } = harness({
      overrides: {
        notifyPush: async () => ({
          attempted: 3, sent: 1, pruned: 0, skipped: 0,
          droppedStreak: 2, droppedCap: 0,
          failures: [{ endpoint: "https://web.push.apple.com/QzKjTest", code: "ECONNRESET" }],
        }),
        publishNtfy: async () => ({ sent: false, status: "failed", statusCode: 500 }),
      },
    });
    await announceRunEnd(
      { sessionId: "s-dropped", sessionName: "Fix the parser", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED } },
      env,
    );
    const line = lines.find((entry) => entry.includes("finished run in s-droppe")); // the line names the session's first 8 characters
    assert.ok(line, `the announcement is reported: ${JSON.stringify(lines)}`);
    // 10 is lib/web-push.ts PUSH_MAX_FAIL_STREAK; the sentence quotes the constant on purpose.
    assert.ok(line.includes("2 subscriptions dropped after 10 silent failures"), line);
    assert.ok(line.includes("no HTTP response (ECONNRESET)"), line);
  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }
});

// The report from session 01a29402 (sandbox era): the worker's run ended, the supervisor's check
// went owed, the notification fired, a minute later the coordinator's recovery prompt ran and its
// end fired the notification a second time — "the notification usually pop out earlier even if
// the session is still running, and it pop out many times for one running session". A supervised
// run whose conversation owes a check, a follow-up, an evaluation or a continuation is not the
// end of the job: the notice is kept, and it is said once, at the conversation's real end.
test("a run that ends with supervision in flight holds the notice, and the verified end says it once", async () => {
  let supervisionPending = true;
  const { env, push, ntfy, local } = harness({ overrides: { supervisionWorkPending: () => supervisionPending } });
  const first = await announceRunEnd(
    { sessionId: "s-sup", sessionName: "Supervised job", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  );
  assert.equal(first.skipped, "supervision-pending");
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0],
    "no notification while the coordinator is about to act on this run");

  // The quiet window re-arms while the supervision stands: the notice is not due.
  assert.equal(await quietTick("s-sup", env), null);
  assert.equal(push.length, 0);

  // The coordinator's recovery run ends verified. The wrapper routes that run through the wake
  // branch, supervision has settled, and the kept notice is said: the user prompt's start, the
  // verified end — one sentence for the whole job, once, on every channel.
  supervisionPending = false;
  const recoveryEnd = ENDED + 61_000;
  const settled = await noteConversationRunSettled("s-sup", { startedAt: ENDED + 1_000, endedAt: recoveryEnd }, env);
  assert.equal(settled?.skipped, undefined);
  assert.deepEqual(push[0].event, { kind: "complete", startedAt: STARTED, endedAt: recoveryEnd },
    "the sentence spans the job: the prompt's start, the recovery run's end");
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1], "one notification, not one per recovery attempt");

  // The notice was said: a later machine settle has nothing left to spend.
  assert.equal(await noteConversationRunSettled("s-sup", { endedAt: recoveryEnd + 5_000 }, env), null);
  assert.equal(push.length, 1);
});

test("a long supervisor loop holds the notice, and the cap never swallows it", async () => {
  const { env } = harness({ overrides: { supervisionWorkPending: () => true } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-sup-cap", sessionName: "Long supervision", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "supervision-pending");
  assert.equal(await quietTick("s-sup-cap", env), null, "the coordinator's loop is conversation work");
  const cap = harness({ now: ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 1_000, overrides: { supervisionWorkPending: () => true } });
  const outcome = await quietTick("s-sup-cap", cap.env);
  assert.equal(outcome?.skipped, undefined, "a supervisor that never settles must not swallow the notice the user is owed");
  assert.equal(cap.push.length, 1);
});

// The report from session 01a29988: the cap tick landed 4s into a live run that had just
// started a new build task — "the notification pops out earlier even if the session is still
// running, and it pops out many times for one running session", the phone buzzing "the task
// ended at 00:45" while the worker was mid-stream. The cap answers a task that will not
// settle; the conversation's own streaming run is never that case — its end is the
// announcement moment the whole design waits for.
test("the cap never speaks a finished task over a run the conversation is streaming", async () => {
  let running = 1;
  const { env } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-cap-live", sessionName: "Streaming", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  // The conversation is streaming its next run: its `agent_start` reached the announcer.
  noteConversationRunStart("s-cap-live");
  const cap = harness({ now: ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 1_000, overrides: { backgroundTasksRunning: () => running } });
  assert.equal(await quietTick("s-cap-live", cap.env), null,
    "the cap is for a task that never settles, not for a conversation at work");
  assert.equal(cap.push.length, 0, "no notification pops out while the session is running");

  // The run ends with the task settled: the verified end says the notice, once.
  running = 0;
  const runEnd = ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 60_000;
  const settled = await noteConversationRunSettled("s-cap-live", { startedAt: ENDED + 5_000, endedAt: runEnd }, cap.env);
  assert.equal(settled?.skipped, undefined);
  assert.equal(cap.push.length, 1, "one notice, spoken at the conversation's real end");
});

test("the cap is blocked by the open wrapper's own answer, not only the announcer's record", async () => {
  // A page opening a session that was already running restores the wrapper mid-run: no
  // `agent_start` reaches the announcer, so the running set stays empty while the conversation
  // streams. The wrapper's own `isRunning()` is the second word, and at the cap it keeps the
  // notice — and keeps it for every fresh cap of a job that is still going.
  let running = 1;
  const { env } = harness({ overrides: { backgroundTasksRunning: () => running } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-cap-restore", sessionName: "Restored", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "background-tasks");
  const registry = new Map([["s-cap-restore", { isRunning: () => true }]]);
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = registry;
  try {
    const cap = harness({ now: ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 1_000, overrides: { backgroundTasksRunning: () => running } });
    assert.equal(await quietTick("s-cap-restore", cap.env), null,
      "the wrapper was restored mid-run: its streaming run is the conversation at work");
    assert.equal(cap.push.length, 0, "no notification for a job the process can see is running");

    // The run ends and the task settles: the next cap says the notice — the cap still never
    // swallows it.
    registry.set("s-cap-restore", { isRunning: () => false });
    running = 0;
    const cap2 = harness({ now: ENDED + DEFERRED_NOTICE_MAX_WAIT_MS + 30_000, overrides: { backgroundTasksRunning: () => running } });
    const outcome = await quietTick("s-cap-restore", cap2.env);
    assert.equal(outcome?.skipped, undefined, "the cap never swallows the notice the user is owed");
    assert.equal(cap2.push.length, 1);
  } finally {
    globalThis.__piSessions = previous;
  }
});

test("a run the supervisor has verified announces straight away: the gate adds no latency to the normal case", async () => {
  // A run ending on the completion marker leaves no owed check, no timer, no evaluator: the
  // probe answers false and the finished-task notice is immediate.
  const { env, push } = harness({ overrides: { supervisionWorkPending: () => false } });
  const outcome = await announceRunEnd(
    { sessionId: "s-sup-done", sessionName: "Verified", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  );
  assert.equal(outcome.skipped, undefined);
  assert.equal(push.length, 1);
});

test("a new prompt during supervision starts a new sentence, not the older job's span", async () => {
  let supervisionPending = true;
  const { env, push } = harness({ overrides: { supervisionWorkPending: () => supervisionPending } });
  await announceRunEnd(
    { sessionId: "s-sup-job", sessionName: "Jobs", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  );
  // The reader sends a fresh prompt while the coordinator is still working on the last job.
  const job2Start = ENDED + 10_000;
  const job2End = ENDED + 40_000;
  assert.equal((await announceRunEnd(
    { sessionId: "s-sup-job", sessionName: "Jobs 2", outcome: { status: "done", startedAt: job2Start, endedAt: job2End }, requestedAt: job2Start },
    env,
  )).skipped, "supervision-pending");
  supervisionPending = false;
  const settled = await noteConversationRunSettled("s-sup-job", { startedAt: job2End + 1_000, endedAt: job2End + 5_000 }, env);
  assert.equal(settled?.skipped, undefined);
  assert.deepEqual(push[0].event, { kind: "complete", startedAt: job2Start, endedAt: job2End + 5_000 },
    "the second job's notice speaks the second job, from its own start");
});

test("a wrapper teardown during supervision keeps the notice for the coordinator's end", async () => {
  const { env, push } = harness({ overrides: { supervisionWorkPending: () => true, backgroundTasksFreshCount: () => 0 } });
  assert.equal((await announceRunEnd(
    { sessionId: "s-sup-flush", sessionName: "Supervised", outcome: { status: "done", startedAt: STARTED, endedAt: ENDED }, requestedAt: STARTED },
    env,
  )).skipped, "supervision-pending");
  await flushHeldCompletion("s-sup-flush");
  assert.equal(push.length, 0, "the teardown does not speak a job the coordinator will continue");
  const after = harness({ overrides: { supervisionWorkPending: () => false, backgroundTasksFreshCount: () => 0 } });
  const outcome = await quietTick("s-sup-flush", after.env);
  assert.equal(outcome?.skipped, undefined, "the kept notice survives the teardown");
  assert.equal(after.push.length, 1, "and it is said once, at the conversation's real end");
});
