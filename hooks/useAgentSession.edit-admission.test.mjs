import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const start = source.indexOf("  const handleEditContent = useCallback(");
const end = source.indexOf("\n\n", start);
assert.ok(start >= 0 && end > start);
const callback = source.slice(start, end);
const js = ts.transpileModule(`${callback}; return handleEditContent;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

/**
 * "Edit from here" opens the prompt's own composer (components/ChatWindow.tsx portal-renders a
 * second ChatInput into the row), so marking an entry as editing must not reach into the
 * conversation's composer at the bottom: a draft in that box is the reader's own message, not a
 * reason to refuse the edit, and refilling it there is the regression this pins. The shape this
 * file used to pin — restore into the composer, refuse with a notice when it is not empty —
 * belonged to the single composer that an edit hijacked.
 */
test("marking a prompt as editing never touches the conversation's composer", () => {
  for (const accepted of [true, false]) {
    const calls = [];
    const input = { replaceMessage(message) { calls.push(["restore", message]); return accepted; } };
    const run = new Function("useCallback", "session", "opts", "addNotice", "t", "setEdit", js)(
      (fn) => fn, { id: "session-a" }, { chatInputRef: { current: input }, editChatInputRef: { current: null } },
      (notice) => calls.push(["notice", notice]), (key) => key, (id) => calls.push(["edit", id]),
    );
    run({ role: "user", content: "historical text" }, "entry-a");
    assert.deepEqual(calls, [["edit", "entry-a"]],
      `the edit opens whatever the dock's composer would have answered (${accepted})`);
  }
});

test("a session that does not exist cannot be edited", () => {
  const calls = [];
  const run = new Function("useCallback", "session", "opts", "addNotice", "t", "setEdit", js)(
    (fn) => fn, undefined, { chatInputRef: { current: null } },
    (notice) => calls.push(["notice", notice]), (key) => key, (id) => calls.push(["edit", id]),
  );
  run({ role: "user", content: "historical text" }, "entry-a");
  assert.deepEqual(calls, [], "no session, no edit, no notice");
});

test("a send knows which box it came from, and only the row's box branches", () => {
  assert.match(source, /source: "dock" \| "edit" = "dock",/);
  assert.match(source, /const sendDraftKey = source === "edit" \? editDraftKey : composerDraftKey;/,
    "a rejected send returns to the box that sent it");
  assert.match(source, /const editTarget = source === "edit" \? editEntryId : null;/,
    "a send from the dock while a row is being rewritten is an ordinary new message");
  assert.match(source, /restoreSubmission\(message, images, sendDraftKey\);/);
});

test("the row's draft is its own, and a cancelled rewrite leaves nothing behind", () => {
  assert.match(source, /const editDraftKey = session\?\.id \? historyEditDraftKey\(session\.id\) : undefined;/);
  assert.match(source, /import \{[^}]*historyEditDraftKey[^}]*\} from "@\/lib\/draft-store";/);
  assert.match(source, /if \(sid && !getDraft\(historyEditDraftKey\(sid\)\)\) pendingHistoryEdits\.delete\(sid\);/,
    "a pending edit survives a reload only with the row's own draft");
  assert.match(source, /clearDraft\(historyEditDraftKey\(session\.id\)\);/,
    "Cancel clears the row's draft, so the next edit starts from the prompt");
});

test("a rejected rewrite is restored to the row's composer, not the dock's", () => {
  assert.match(source, /editChatInputRef\?: React\.RefObject<ChatInputHandle \| null>;/);
  assert.match(
    source,
    /const input = destinationDraftKey && destinationDraftKey === editKey\s*\? \(opts\.editChatInputRef\?\.current \?\? opts\.chatInputRef\?\.current\)\s*: opts\.chatInputRef\?\.current;/,
  );
});

test("steering and the outbox are the dock's box, so no pending-edit guard gates them", () => {
  assert.doesNotMatch(source, /A pending history edit must branch when sent/);
  const steer = source.slice(source.indexOf("const sendStreamingPrompt"), source.indexOf("const handleSteer"));
  const followUp = source.slice(source.indexOf("const handleFollowUp"), source.indexOf("const handleQueuedMessageAction"));
  assert.ok(steer.length > 0 && followUp.length > 0, "both dock senders are in the source");
  assert.doesNotMatch(steer, /editEntryId/, "a steer from the dock joins the run, edit row open or not");
  assert.doesNotMatch(followUp, /editEntryId/, "an outbox message from the dock queues, edit row open or not");
});
