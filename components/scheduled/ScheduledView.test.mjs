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

test("the detail's All tasks control rides the app header's leftmost corner", async () => {
  const appShell = await readFile(new URL("../AppShell.tsx", import.meta.url), "utf8");
  const css = await readFile(new URL("../../app/native-theme.css", import.meta.url), "utf8");
  assert.match(
    source,
    /export type Mode = \{ kind: "list" \} \| \{ kind: "detail"; id: string \} \| \{ kind: "edit"; id: string \| null \}/,
    "the page's mode is the shell's type to read"
  );
  assert.match(source, /mode: Mode;\n  onModeChange: \(mode: Mode\) => void;/, "the shell drives the page mode");
  const detailBlock = source.slice(source.indexOf('{effectiveMode.kind === "detail" && selected && ('));
  assert.ok(detailBlock.length > 100, "the detail block is in the page source");
  assert.doesNotMatch(detailBlock.slice(0, 400), /className="scheduled-back"/, "the detail body carries no back chip of its own");
  assert.match(
    source,
    /if \(mode\.kind === "detail" && !selected\) onModeChange\(\{ kind: "list" \}\);/,
    "a vanished task reports the list back up, so the header's chip hides with it"
  );
  assert.match(appShell, /className="scheduled-back app-topbar-scheduled-back"/, "the header draws the All tasks chip");
  assert.match(appShell, /scheduledOpen && scheduledMode\.kind === "detail"/, "the chip shows only for a task's detail");
  assert.match(
    appShell,
    /<ScheduledView\s+mode=\{scheduledMode\}\s+onModeChange=\{setScheduledMode\}/,
    "the shell passes the mode and the setter, not a remount key"
  );
  assert.match(
    css,
    /\.app-topbar \.app-topbar-scheduled-back \{[\s\S]*?order: -3;[\s\S]*?pointer-events: auto;/,
    "the chip sits at the bar's leftmost corner and takes the pointer back from the drag region"
  );
  assert.equal(englishMessages["scheduled.back"], "All tasks");
});
