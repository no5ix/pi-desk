import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { deliveredSessions } = await createJiti(import.meta.url).import("./api.ts");

test("delivered session IDs include a reminted target only after prompt acceptance", () => {
  const runs = [
    {
      runId: "legacy", taskId: "task", trigger: "manual", status: "succeeded",
      sessionId: "legacy-session",
    },
    {
      runId: "reminted", taskId: "task", trigger: "manual", status: "succeeded",
      sessionId: "opened-session", targetSessionId: "original-target", promptAccepted: true,
    },
    {
      runId: "rejected", taskId: "task", trigger: "manual", status: "failed",
      targetSessionId: "not-delivered", promptAccepted: false,
    },
  ];

  assert.deepEqual(deliveredSessions(runs), [
    "opened-session",
    "original-target",
    "legacy-session",
  ]);
});
