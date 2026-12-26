import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./ScheduledView.tsx", import.meta.url), "utf8");
const { englishMessages } = await createJiti(import.meta.url).import("../../lib/i18n/locale-plugins.ts");

test("a Send Later detail opens its session instead of its editor", async () => {
  assert.match(source, /import \{ isSendLaterTask \} from "@\/lib\/send-later"/, "Send Later rows are recognised by the composer's own predicate");
  assert.match(source, /isSendLaterTask\(selected\) && selected\.targetSessionId[\s\S]*?t\("scheduled\.openSession"\)/, "a targeted Send Later detail wears Open session, not Edit");
  assert.match(source, /async function openTargetSession\(task: ScheduledTaskView\)[\s\S]*?onOpenSession\(task\.targetSessionId\)[\s\S]*?scheduled\.sessionMissing/, "opening a deleted target says so in words");
  assert.equal(englishMessages["scheduled.openSession"], "Open session");
});

test("scheduler owner notice explains the lease and offers only safe takeover", async () => {
  assert.match(source, /schedulerOwnerInfo/);
  assert.match(source, /const ownerTakeoverReady = Boolean\(schedulerOwnerInfo && \(!schedulerOwnerInfo\.fresh \|\| !schedulerOwnerInfo\.alive\)\)/);
  assert.match(source, /scheduledApi\.takeoverScheduler\(\)/);
  assert.match(source, /refreshScheduledTasks\(\)/);
  assert.match(source, /ownerTakeoverReady &&/);
  assert.equal(englishMessages["scheduled.takeOver"], "Take over");
});
