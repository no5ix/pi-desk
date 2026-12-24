import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const messageDisplay = await readFile(new URL("../lib/message-display.ts", import.meta.url), "utf8");
const messageViewSource = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");

test("groups the leading segment when the history page starts mid-turn", () => {
  // A turn longer than the initial page loses its anchor, and the old loop
  // flattened every message before the first anchor instead of grouping them.
  assert.match(source, /const hasAnchor = isMessageGroupAnchor\(msg\)/);
  assert.match(source, /if \(!hasAnchor && idx !== 0\)/);
  assert.match(source, /const userIdx = hasAnchor \? idx : -1/);
  assert.match(source, /const groupStartIdx = hasAnchor \? idx : 0/);
  assert.match(source, /if \(hasAnchor\) rendered\.push\(renderMessage\(userIdx\)\)/);
});

test("process details never open themselves", () => {
  // A stopped task, a stopped session and a running turn's older work all fold
  // into the card, and it opens collapsed every time. Nothing here may pass a
  // truthy defaultExpanded: opening a session used to expand the card, and an
  // unanswered turn expanded it by default.
  assert.match(source, /<ProcessDetailsGroup[\s\S]*?defaultExpanded=\{false\}/);
  assert.doesNotMatch(source, /defaultExpanded=\{!finalAnswerMessage\}/);
  assert.doesNotMatch(source, /defaultExpanded=\{[^f][^}]*\}/);
});

test("the running turn folds everything but its trailing blocks", () => {
  // Live tail: the blocks the user is watching stay unfolded, the rest fold.
  // The count is a named constant, and a finished turn folds all of them.
  assert.match(source, /const LIVE_PROCESS_TAIL_BLOCKS = 8;/);
  assert.match(
    source,
    /const foldCount = liveTail\s*\?\s*Math\.max\(0, processIndexes\.length - LIVE_PROCESS_TAIL_BLOCKS\)\s*:\s*processIndexes\.length;/,
  );
  // Only the live tail unfolds: `liveTail` is the running session's last group.
  assert.match(source, /const liveTail = \(sessionBusy \|\| isStreaming\) && endIdx === messages\.length/);
});

test("an unfolded block keeps its own ref so the rail and search find it", () => {
  // The folded views are `attachRef: false` (the group wrapper carries the ref);
  // the blocks past the fold line carry their own.
  assert.match(source, /const attachRef = index >= foldCount;/);
  assert.match(source, /renderMessage\(processIdx, \{\s*attachRef,\s*keyPrefix: "process",/);
});

test("a running turn has one Edited files panel, above the composer", () => {
  // The live card is the only file list while the agent works; the reply's own
  // card appears when the turn ends, so a finished turn shows exactly one.
  assert.match(source, /const liveWrittenFiles = useMemo\(/);
  assert.match(source, /if \(!sessionBusy && !isStreaming\) return EMPTY_WRITTEN_FILES;/);
  // The running turn's files ride the Task Progress card's "Edited files" panel: the band's
  // strip switches between the plan and this list in one card of one width.
  assert.match(source, /files=\{liveWrittenFiles\}/);
  assert.match(source, /const turnWrittenFiles = liveTail\s*\?\s*EMPTY_WRITTEN_FILES\s*:\s*getTurnWrittenFiles\(/);
  // The standalone live card is the fallback the card can't host (a side chat, a locked chat):
  // it renders only while the Task Progress card is not shown, so a running turn never shows
  // two file lists. The card's rows stay the same component.
  assert.match(source, /SESSION_WRITTEN_FILES_PANEL_ENABLED && liveWrittenFiles\.length > 0 && !showTaskProgress/);
  assert.match(source, /<TurnWrittenFiles\s+files=\{liveWrittenFiles\}\s+defaultExpanded=\{false\}/);
  // The card sits in the composer overlay, whose height the spacers already track. The dock's
  // card is rendered there directly; a prompt being rewritten opens its own card in its row.
  const composerIndex = source.indexOf("{chatInputElement}");
  const liveCardIndex = source.indexOf('className="chat-live-files"');
  assert.ok(liveCardIndex > 0 && liveCardIndex < composerIndex);
});

test("a finished background task ends the turn, so the report above it never folds", () => {
  // A turn's report is the LAST assistant answer inside its anchors, and the group can only
  // fold up to an anchor. So the guarantee lives in the anchor list: the task manager's
  // finished-task notice must end the turn, exactly as a subagent completion does. Without it
  // the run the notice woke has the last word, and the report the conversation ended with
  // disappears into the collapsed card the moment the last task lands.
  assert.match(source, /while \(endIdx < messages\.length && !isMessageGroupAnchor\(messages\[endIdx\]\)\) endIdx \+= 1;/);
  assert.match(source, /const finalAssistantIdx = findFinalAssistantIndex\(messages, userIdx, endIdx\);/);
  // The notice is an anchor, keyed on the extension's own type name and nothing else.
  assert.match(messageDisplay, /import \{ BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE \} from "\.\/background-tasks\/notification\.ts";/);
  const anchorBody = messageDisplay.slice(
    messageDisplay.indexOf("export function isMessageGroupAnchor"),
    messageDisplay.indexOf("export function isEmptyThinkingBlock"),
  );
  assert.ok(anchorBody.length > 0, "isMessageGroupAnchor is the one anchor rule");
  assert.match(anchorBody, /message\.customType === BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE/);
  assert.match(anchorBody, /message\.customType === "subagent-notification"/);
});

test("a stopped session keeps its Edited files card", () => {
  // The composer's live card is the list only while the turn runs. A turn cut short — a
  // stopped session, an aborted tool call — has no report row, and the report's footer is
  // the only other place the card lives, so stopping hid what the agent wrote. The card
  // gets its own row, in the transcript (not the composer band), under the turn's blocks.
  assert.match(source, /if \(!finalAnswerMessage && turnWrittenFiles\.length > 0\)/);
  assert.match(source, /<div className="chat-turn-files-tail"[^>]*>[\s\S]*?<TurnWrittenFiles\s+files=\{turnWrittenFiles\}/);
  const tailCardIndex = source.indexOf('className="chat-turn-files-tail"');
  const composerIndex = source.indexOf("{chatInputElement}");
  assert.ok(tailCardIndex > 0 && tailCardIndex < composerIndex);
  // Folded like every other card in the chat: the tail card and the report's footer card
  // pass no defaultExpanded, so the component's folded default is what the reader sees.
  // A 37-file turn that opened itself pushed 37 rows into the transcript and buried the
  // answer the reader had scrolled to.
  assert.doesNotMatch(source, /<TurnWrittenFiles[\s\S]{0,400}?defaultExpanded=\{true\}/, "no chat card starts open");
  const tailTag = source.slice(tailCardIndex, source.indexOf("/>", tailCardIndex));
  assert.match(tailTag, /<TurnWrittenFiles/, "the tail row carries the shared card");
  assert.ok(!tailTag.includes("defaultExpanded"), "the tail card takes the component's folded default");
  // The finished turn's card lives in the report's footer, which MessageView draws.
  const footerCardIndex = messageViewSource.indexOf("<TurnWrittenFiles");
  assert.ok(footerCardIndex > 0, "the report's footer renders the Edited files card");
  const footerTag = messageViewSource.slice(footerCardIndex, messageViewSource.indexOf("/>", footerCardIndex));
  assert.ok(!footerTag.includes("defaultExpanded"), "the report's footer card takes the folded default too");
});

test("the Task Progress plan round-trip keeps the turn's report visible", () => {
  // A report, the plan chrome (update_plan/advance_task call, the pi-desk-task-plan
  // row, its result), and a one-line closer are ONE answer. The plan rows render
  // nothing in the transcript, so folding the report behind the closer buried the
  // text the reader came back for inside a 66-message Process details card.
  assert.match(
    source,
    /const chainStartIdx = finalAnswerMessage\s*\?\s*findAnswerChainStart\(messages, userIdx, finalAssistantIdx\)\s*:\s*finalAssistantIdx;/,
  );
  assert.match(source, /if \(chainStartIdx < finalAssistantIdx && processIdx >= chainStartIdx\) break;/);
  assert.match(
    source,
    /for \(let chainIdx = chainStartIdx; chainIdx < finalAssistantIdx; chainIdx\+\+\) \{\s*rendered\.push\(renderMessage\(chainIdx\)\);/,
  );
  // The rule itself is pure and tested in lib/message-display.test.mjs.
  assert.match(messageDisplay, /export const TASK_PLAN_TOOL_NAMES/);
  assert.match(messageDisplay, /export function findAnswerChainStart\(/);
});
