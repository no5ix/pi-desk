import assert from "node:assert/strict";
import test from "node:test";

import {
  readSupervisorNoticeDetails,
  supervisorNoticeFromMessage,
  supervisorNoticeMessage,
  supervisorNoticeText,
  SUPERVISOR_NOTICE_CUSTOM_TYPE,
} from "./supervisor-notice.ts";

const notice = {
  trigger: "blocked",
  reason: "The worker needs account-owner authorization.",
  instruction: null,
  refusedStop: false,
  delivery: "none",
  evaluatorSessionId: "evaluator-1",
};

test("the supervisor notice is display-only and carries the assessment", () => {
  const message = supervisorNoticeMessage(notice);
  assert.equal(message.customType, SUPERVISOR_NOTICE_CUSTOM_TYPE);
  assert.equal(message.display, true);
  assert.equal(message.details.version, 1);
  assert.equal(message.details.reason, notice.reason);
  assert.equal(supervisorNoticeFromMessage(message)?.evaluatorSessionId, "evaluator-1");
  assert.equal(message.content, `Pi Supervisor: ${notice.reason}`);
});

test("the notice never duplicates a BLOCKED prompt or delivery narration", () => {
  const message = supervisorNoticeMessage({
    ...notice,
    instruction: "Prepare the release notes, then ask the user once.",
    delivery: "sent",
  });
  assert.ok(message.content.includes(notice.reason));
  assert.ok(!message.content.includes("Prepare the release notes"));
  assert.ok(!message.content.includes("next prompt"));
  assert.ok(!message.content.includes("coordinator"));
});

test("an assessment-only notice states the assessment alone", () => {
  const message = supervisorNoticeMessage({
    ...notice,
    trigger: "subagent_silent",
    reason: "The child is active and producing useful output.",
    instruction: null,
    delivery: "none",
  });
  assert.equal(message.content, "Pi Supervisor: The child is active and producing useful output.");
  assert.equal(message.details.instruction, null);
  assert.equal(message.details.delivery, "none");
});

test("Test Mode remains visible without adding evaluator instructions", () => {
  const standin = supervisorNoticeMessage({ ...notice, testMode: "standin" });
  assert.match(standin.content, /^Pi Supervisor, Test Mode \(the app answered in place of the evaluator\):/);
  assert.ok(standin.content.includes(notice.reason));
  assert.ok(!standin.content.includes("next step"));
  assert.equal(readSupervisorNoticeDetails(standin.details)?.testMode, "standin");
});

test("legacy notice details remain readable", () => {
  const legacy = readSupervisorNoticeDetails({
    version: 1,
    trigger: "blocked",
    reason: "An older evaluator assessment.",
    instruction: "An older instruction.",
  });
  assert.equal(legacy?.delivery, "sent");
  assert.equal(legacy?.instruction, "An older instruction.");
  const legacyNone = readSupervisorNoticeDetails({
    version: 1,
    trigger: "blocked",
    reason: "No instruction.",
    instruction: null,
  });
  assert.equal(legacyNone?.delivery, "none");
});

test("foreign and incomplete payloads are rejected safely", () => {
  assert.equal(readSupervisorNoticeDetails(null), null);
  assert.equal(readSupervisorNoticeDetails("text"), null);
  assert.equal(readSupervisorNoticeDetails({ version: 2, trigger: "blocked", reason: "x" }), null);
  assert.equal(readSupervisorNoticeDetails({ version: 1, trigger: "other", reason: "x" }), null);
  assert.equal(readSupervisorNoticeDetails({ version: 1, trigger: "blocked" }), null);
  assert.equal(supervisorNoticeFromMessage({
    role: "custom", customType: "something-else", content: "", display: true, timestamp: 0, details: {},
  }), null);
});
