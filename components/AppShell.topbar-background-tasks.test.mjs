import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * The title row's background-tasks chip, and the number it wears.
 *
 * The chip is the app's only always-on signal of background work: it opens the task card, and it
 * is the control the reader looks at from a fresh composer, from a sibling conversation, and
 * after a page reload. Every one of those cases used to read the **selected conversation's**
 * counts, and the counts are per conversation — so the chip went to nothing and hid while tasks
 * ran in the same project. The numbers are the project's now, and the chip's gate is presence of
 * news, exactly as the card's own list is project-wide.
 */

const shell = readFileSync(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
const button = readFileSync(new URL("../components/TopbarBackgroundTasksButton.tsx", import.meta.url), "utf8");

test("the chip's numbers are the project's, with the conversation as the fallback", () => {
  assert.match(
    shell,
    /const bgTasksProject = bgTasksRunning\.projectCounts\(visibleProjectCwd\);/,
    "the project the header is showing is what the chip counts",
  );
  assert.match(shell, /const bgTasksChipRunning = bgTasksProject\.running > 0 \? bgTasksProject\.running : bgTasksRunningCount;/, "the conversation's own number is the fallback, never the whole answer");
  assert.match(shell, /const bgTasksChipUnseenFailed = bgTasksProject\.unseenFailed > 0 \? bgTasksProject\.unseenFailed : bgTasksUnseenFailed;/, "so is its unread failure");
  // A chat is not a project (`visibleProjectCwd` is null there), and the fallback is what keeps
  // its chip working from the conversation's own counts.
  assert.match(shell, /const visibleProjectCwd = isChatWorkspaceActive \? null : activeCwd;/, "the chip's project is the header's project, and a chat has none");
});

test("the chip shows on news and while its own card is open, and wears those numbers", () => {
  const gate = /showChat && !pageOpen && \(bgTasksHasNews \|\| activeTopPanel === "tasks"\) && \(\s*<TopbarBackgroundTasksButton[\s\S]{0,240}?running=\{bgTasksChipRunning\}\s*unseenFailed=\{bgTasksChipUnseenFailed\}/;
  assert.match(shell, gate, "the gate is the project's news, and the button wears the project's numbers");
  assert.match(shell, /const bgTasksHasNews = bgTasksChipRunning > 0 \|\| bgTasksChipUnseenFailed > 0;/, "no news, no chip: a permanent 0 is a badge that says nothing");
  assert.match(shell, /const bgTasksRunningCount = bgTasksRunning\.runningIn\(selectedSession\?\.id\);/, "the conversation's own count is still read, for the controls of one conversation");
});

test("the sidebar's rows keep asking about their own conversation", () => {
  // The chip is the project's; a row is one conversation. Merging them the other way would put a
  // project's count on every row of that project.
  assert.match(shell, /<BackgroundTasksRunningProvider running=\{bgTasksRunning\.runningBySession\}>/, "the provider carries the per-conversation map");
  assert.match(button, /running: number;/, "a row's chip takes one conversation's number");
});

test("the chip's control opens the card the number describes", () => {
  // The chip and the card are one control: the number is the project's, and the card the chip
  // opens is the project's list. A chip that opened nothing, or a card of one conversation under
  // a project's number, is the pair that made the count unreadable.
  assert.match(shell, /onToggle=\{\(\) => toggleTopPanel\("tasks"\)\}/, "the chip toggles the card");
  assert.match(
    shell,
    /<BackgroundTasksPanel\s*sessionId=\{selectedSession\?\.id \?\? null\}\s*open=\{activeTopPanel === "tasks"\}/,
    "the card opens on the chip's state, and answers for a folder's conversations",
  );
});
