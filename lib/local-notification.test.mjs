import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  raiseMacNotification,
  raiseMacNotificationWithDetail,
} = await createJiti(import.meta.url).import("./local-notification.ts");

function envFor(result, { supported = true } = {}) {
  const run = async () => result;
  return { run, supported: () => supported };
}

test("a clean osascript exit is a raised banner", async () => {
  const outcome = await raiseMacNotificationWithDetail(
    { title: "Fix the parser", body: "The task lasted 0h01m49s." },
    envFor({ code: 0, stdout: "", stderr: "" }),
  );
  assert.deepEqual(outcome, { raised: true, detail: null });
});

test("osascript's own complaint is the detail when the banner is refused", async () => {
  const outcome = await raiseMacNotificationWithDetail(
    { title: "Fix the parser", body: "The task lasted 0h01m49s." },
    envFor({ code: 1, stdout: "", stderr: "  User was denied interaction. \n" }),
  );
  assert.equal(outcome.raised, false);
  assert.equal(outcome.detail, "User was denied interaction.");
});

test("a bare non-zero exit says so, and a platform that raises nothing says that", async () => {
  const exit = await raiseMacNotificationWithDetail(
    { title: "Fix the parser", body: "The task lasted 0h01m49s." },
    envFor({ code: 2, stdout: "", stderr: "" }),
  );
  assert.equal(exit.detail, "osascript exit 2");

  const platform = await raiseMacNotificationWithDetail(
    { title: "Fix the parser", body: "The task lasted 0h01m49s." },
    envFor({ code: 0, stdout: "", stderr: "" }, { supported: false }),
  );
  assert.deepEqual(platform, { raised: false, detail: "this platform raises nothing" });
});

test("the boolean wrapper keeps its shape for callers that only ask raised/not-raised", async () => {
  assert.equal(
    await raiseMacNotification({ title: "Fix the parser", body: "done" }, envFor({ code: 0, stdout: "", stderr: "" })),
    true,
  );
  assert.equal(
    await raiseMacNotification({ title: "Fix the parser", body: "done" }, envFor({ code: 1, stdout: "", stderr: "denied" })),
    false,
  );
});

test("nothing to say is not a silent success", async () => {
  const outcome = await raiseMacNotificationWithDetail(
    { title: "   ", body: "\n" },
    envFor({ code: 0, stdout: "", stderr: "" }),
  );
  assert.deepEqual(outcome, { raised: false, detail: "nothing to say" });
});
