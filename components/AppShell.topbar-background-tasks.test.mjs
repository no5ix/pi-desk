import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * The title row's background-tasks chip, and the number it wears.
 *
 * The chip is the app's only always-on signal of background work, and it opens the task card. The
 * card answers for **one conversation** — `app/api/background-tasks` takes a session id, and
 * `components/BackgroundTasksPanel.test.mjs` pins that the card says nothing about the project's
 * other conversations — so the chip's number has to be that conversation's. It used to be the sum
 * over the folder's live conversations, and the pair was unreadable: the chip breathed `1` over a
 * card that read "No background tasks", and the fresh composer wore a chip for work the
 * conversation on screen had none of. Which sibling of the project is busy is the sidebar's
 * per-row running mark, and that is where it is read.
 */

const shell = readFileSync(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
const button = readFileSync(new URL("../components/TopbarBackgroundTasksButton.tsx", import.meta.url), "utf8");
const runningHook = readFileSync(new URL("../hooks/useBackgroundTasksRunning.ts", import.meta.url), "utf8");

test("the chip's numbers are the conversation the header is showing", () => {
  assert.match(
    shell,
    /const bgTasksRunningCount = bgTasksRunning\.runningIn\(selectedSession\?\.id\);/,
    "the running count is the selected conversation's own",
  );
  assert.match(
    shell,
    /const bgTasksUnseenFailed = bgTasksRunning\.unseenFailedIn\(selectedSession\?\.id\);/,
    "so is its unread failure",
  );
  assert.match(shell, /const bgTasksChipRunning = bgTasksRunningCount;/, "the chip wears that number, unchanged");
  assert.match(shell, /const bgTasksChipUnseenFailed = bgTasksUnseenFailed;/, "and that failure count");
  // The folder sum is the regression: it is a number the card the chip opens cannot back up.
  assert.doesNotMatch(shell, /const bgTasksChipRunning = bgTasksProject/, "the chip never wears a folder's sum");
  assert.doesNotMatch(shell, /const bgTasksChipRunning = bgTasksRunning\.projectCounts\(/, "the chip never wears a folder's sum");
});

test("no conversation, no news, no chip", () => {
  // The fresh composer has no session, so the conversation's numbers are zero and the chip is
  // absent; the card keeps the control it hangs under while it is open.
  assert.match(
    runningHook,
    /\(sessionId: string \| null \| undefined\) => \(sessionId \? counts\[sessionId\]\?\.running \?\? 0 : 0\)/,
    "a page with no conversation reads zero, never the folder's number",
  );
  const gate = /showChat && !pageOpen && \(bgTasksHasNews \|\| activeTopPanel === "tasks"\) && \(\s*<TopbarBackgroundTasksButton[\s\S]{0,240}?running=\{bgTasksChipRunning\}\s*unseenFailed=\{bgTasksChipUnseenFailed\}/;
  assert.match(shell, gate, "the gate is the conversation's news, and the button wears those numbers");
  assert.match(
    shell,
    /const bgTasksHasNews = bgTasksChipRunning > 0 \|\| bgTasksChipUnseenFailed > 0;/,
    "no news, no chip: a permanent 0 is a badge that says nothing",
  );
});

test("the sidebar's rows keep asking about their own conversation", () => {
  // A row is one conversation, exactly like the chip. Merging them the other way would put a
  // project's count on every row of that project.
  assert.match(shell, /<BackgroundTasksRunningProvider running=\{bgTasksRunning\.runningBySession\}>/, "the provider carries the per-conversation map");
  assert.match(button, /running: number;/, "the chip takes one conversation's number");
});

test("the chip's control opens the card the number describes", () => {
  // The chip and the card are one control: the number counts one conversation and the card the
  // chip opens lists that same conversation. A project's number above a conversation's list is
  // the pair that made the count unreadable.
  assert.match(shell, /onToggle=\{\(\) => toggleTopPanel\("tasks"\)\}/, "the chip toggles the card");
  assert.match(
    shell,
    /<BackgroundTasksPanel\s*sessionId=\{selectedSession\?\.id \?\? null\}\s*open=\{activeTopPanel === "tasks"\}/,
    "the card opens on the chip's state, for the conversation the number counted",
  );
});
