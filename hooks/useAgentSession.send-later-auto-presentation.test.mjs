import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const hook = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8");

test("timer-started Send Later uses the existing Send Now row and entrance path without redispatching", () => {
  assert.match(hook, /event\.type === "run_preparing"/);
  assert.match(hook, /handleSendNowTask\(task, false, event\.runId, event\.sessionId\)/);

  const start = hook.indexOf("const handleSendNowTask =");
  const end = hook.indexOf("const executeBash", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const sendNow = hook.slice(start, end);

  assert.match(sendNow, /armPromptEntrance\(submissionId\)/,
    "automatic presentation must use the same registered-row entrance animation as Send Now");
  assert.match(sendNow, /if \(!dispatchRun\)/,
    "automatic presentation must stop before calling the scheduler's Send Now endpoint");
  assert.match(sendNow, /scheduler already owns this run/,
    "the scheduler remains the only prompt dispatcher");
});

test("a second timer delivery cannot overwrite an unreconciled optimistic prompt row", () => {
  const start = hook.indexOf('if (event.type === "run_preparing")');
  const end = hook.indexOf('if (event.type === "run_started")', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const preparing = hook.slice(start, end);

  assert.match(preparing, /optimisticPendingMessageRef\.current !== null/,
    "a later delivery must not replace the first delivery's pending prompt reference");
  assert.match(preparing, /optimisticUserMessageKeyRef\.current !== null/,
    "the later delivery must not replace the first delivery's row identity");
  assert.equal((preparing.match(/optimisticPendingMessageRef\.current !== null/g) ?? []).length, 2,
    "both the initial event check and the asynchronous task-read check must close the race");
  assert.equal((preparing.match(/optimisticUserMessageKeyRef\.current !== null/g) ?? []).length, 2,
    "both checks must protect the single optimistic row slot");
});

test("folder-targeted Send Later presentation is limited to its owning New Session page", () => {
  assert.match(hook, /readSendLaterDockIds\(newSessionCwd\)\.includes\(event\.taskId\)/);
  assert.match(hook, /promoteNewSession\(presentationSessionId, 1, promptText\)/);
  assert.match(hook, /retainScheduledTaskStream\(\)/,
    "the active chat must hold the scheduled event stream while it can present the prompt");
});
