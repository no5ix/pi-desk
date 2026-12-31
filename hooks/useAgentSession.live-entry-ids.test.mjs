// The pairing between a rendered row and the session entry it became, on a live run.
//
// `entryIds` is parallel to `messages`, and a row's whole address is `entryIds[i]`:
// its deferred thinking, its tool result's full text, its Fork, its "Branch in new
// chat". The event stream names those ids as the run appends entries.
//
// The pairing has exactly one place where a row is *replaced* rather than appended —
// the delivered copy of the prompt the composer put on screen optimistically. That
// row's slot in `entryIds` already exists (the alignment effect handed one over when
// the bubble rendered), so its id goes into the slot. An id pushed into the *queue*
// instead has no row of its own: the next live append takes it, every live row after
// that is addressed by its neighbour's entry, the thinking card's read names a user
// entry, the route answers 404 down the retry ladder, and the card calls a complete
// reply's reasoning "unavailable" while the run is still going.
//
// This drives the real handler, the real queue, the real tail-slot rule and the real
// alignment effect against a miniature of the state they mutate.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const sourceFile = ts.createSourceFile(
  "useAgentSession.ts",
  readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX,
);

function findNode(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => findNode(child, predicate));
}

function transpiled(text) {
  return new Script(ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
}

function callbackScript(name) {
  const declaration = findNode(sourceFile, (node) =>
    ts.isVariableDeclaration(node)
    && node.name.getText(sourceFile) === name
    && ts.isCallExpression(node.initializer)
    && node.initializer.expression.getText(sourceFile) === "useCallback");
  assert.ok(declaration, `useCallback ${name} is part of the hook`);
  return transpiled(declaration.initializer.arguments[0].getText(sourceFile));
}

function effectScript(marker) {
  const call = findNode(sourceFile, (node) =>
    ts.isCallExpression(node)
    && node.expression.getText(sourceFile) === "useEffect"
    && node.getText(sourceFile).includes(marker));
  assert.ok(call, `the effect containing ${JSON.stringify(marker)} is part of the hook`);
  return transpiled(call.arguments[0].getText(sourceFile));
}

const handleAgentEventScript = callbackScript("handleAgentEvent");
const queueLiveEntryIdScript = callbackScript("queueLiveEntryId");
const replaceTrailingEntryIdScript = callbackScript("replaceTrailingEntryId");
const resetLiveEntryIdsScript = callbackScript("resetLiveEntryIds");
const alignEntryIdsScript = effectScript("const deficit = messages.length - entryIds.length;");

/** The vm context has its own `Array`, so a list read out of it is copied into a host
 *  array before it is compared. */
function plain(list) {
  return Array.from(list, (id) => String(id));
}

/** The text a user message carries, in the shape `userMessageKey` reads. */
function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => block.text).join("\n");
}

/** A miniature of the hook's row list: `messages`, `entryIds`, the id queue, and the
 *  render that assigns the refs and runs the alignment effect. */
function model() {
  const state = { messages: [], entryIds: [] };
  const refs = {
    pendingEntryIdsRef: { current: [] },
    messagesRef: { current: [] },
    optimisticUserMessageKeyRef: { current: null },
    optimisticPendingMessageRef: { current: null },
    agentRunningRef: { current: true },
  };
  const setMessages = (update) => {
    state.messages = typeof update === "function" ? update(state.messages) : update;
  };
  const setEntryIds = (update) => {
    state.entryIds = typeof update === "function" ? update(state.entryIds) : update;
  };

  const queueLiveEntryId = queueLiveEntryIdScript.runInNewContext({
    pendingEntryIdsRef: refs.pendingEntryIdsRef,
  });
  const replaceTrailingEntryId = replaceTrailingEntryIdScript.runInNewContext({
    pendingEntryIdsRef: refs.pendingEntryIdsRef,
    setEntryIds,
  });
  const resetLiveEntryIds = resetLiveEntryIdsScript.runInNewContext({
    pendingEntryIdsRef: refs.pendingEntryIdsRef,
  });
  const commitEffect = alignEntryIdsScript.runInNewContext({
    pendingEntryIdsRef: refs.pendingEntryIdsRef,
    setEntryIds,
    get messages() { return state.messages; },
    get entryIds() { return state.entryIds; },
  });
  const handle = handleAgentEventScript.runInNewContext({
    agentRunningRef: refs.agentRunningRef,
    messagesRef: refs.messagesRef,
    optimisticUserMessageKeyRef: refs.optimisticUserMessageKeyRef,
    optimisticPendingMessageRef: refs.optimisticPendingMessageRef,
    setMessages,
    queueLiveEntryId,
    replaceTrailingEntryId,
    isSystemMessageEvent: (event) => event?.message?.role === "system",
    // The stall mirror is real code on the progress path: the miniature answers "no stall
    // recorded", which is exactly the state a run that never went silent has.
    isAgentProgressEvent: (event) => event?.type === "message_update",
    isSupervisorNotice: () => false,
    runStallRef: { current: null },
    setRunStall() {},
    normalizeToolCalls: (message) => message,
    userMessageKey: (message) => JSON.stringify({ text: textOf(message) }),
    // A Send-now row is merged with the scheduler's delivered entry by the prompt's
    // plain text (the page did not mint the runner's entry id); the harness extracts the
    // merge code, so the text reader has to exist in the sandbox beside `userMessageKey`.
    userPromptTextOf: (message) => {
      const c = message && message.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.filter((b) => b && b.type === "text").map((b) => b.text).join("");
      return "";
    },
    dispatch() {},
    setAgentPhase() {},
    // A live row's entry id advances the branch leaf (the handler's live-entry block). The
    // miniature has no loaded history, so the leaf starts as the hook's own initial null and
    // the advance's setters are inert; the miniature asserts the id pairing, not the leaf.
    historyBranchTokenRef: { current: null },
    activeLeafIdRef: { current: null },
    setActiveLeafId() {},
    dispatchHistoryRows() {},
    setData() {},
    console,
  });

  /** The render: refs are assigned every render, then the alignment effect runs. */
  const commit = () => {
    refs.messagesRef.current = state.messages;
    commitEffect();
  };

  /** The composer's optimistic bubble: the row is on screen, its entry is unknown. */
  const sendOptimistic = (text) => {
    setMessages((prev) => [...prev, { role: "user", content: [{ type: "text", text }] }]);
    refs.optimisticUserMessageKeyRef.current = JSON.stringify({ text });
    queueLiveEntryId("");
    commit();
  };

  return {
    state, refs, handle, commit, sendOptimistic,
    queueLiveEntryId, replaceTrailingEntryId,
    // A wholesale window replacement (a session switch, the view cache's fast path, a session
    // reload): the rows are swapped for a window read from the file, and the ids queued for the
    // rows that left go with them.
    replaceWindow: (messages, entryIds) => {
      setMessages(messages);
      setEntryIds(entryIds);
      resetLiveEntryIds();
      commit();
    },
    user: (text) => ({ role: "user", content: [{ type: "text", text }] }),
    assistant: (chars) => ({
      role: "assistant",
      content: [{ type: "thinking", thinking: "x".repeat(chars), deferred: true }],
    }),
    toolResult: (id) => ({ role: "toolResult", toolCallId: id, content: [] }),
    end: (entryId, message, extra = {}) => handle({ type: "message_end", entryId, message, ...extra }),
  };
}

test("a live row replaced in place keeps its own entry id, and the next row keeps the next", () => {
  const m = model();
  m.sendOptimistic("Fix the card");
  assert.deepStrictEqual(plain(m.state.entryIds), [""], "the bubble's slot opens empty");

  // The stream delivers that same prompt and names the entry it became: the row is
  // replaced in place, so the id belongs to the slot that is already there.
  m.end("e-user", m.user("Fix the card"), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user"], "the delivery names the row already on screen");

  // The answer that follows takes the id the stream names for it — not the prompt's.
  m.end("e-asst", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(
    plain(m.state.entryIds), ["e-user", "e-asst"],
    "an id left in the queue by the delivery shifts every live row after it",
  );
  assert.deepStrictEqual(plain(m.refs.pendingEntryIdsRef.current), [], "no id is left to shift a later row");

  // The run goes on: the pairing stays parallel row by row, so a deferred thinking
  // card reads the entry that holds its own reply.
  m.end("e-tool", m.toolResult("t1"));
  m.commit();
  m.end("e-asst2", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user", "e-asst", "e-tool", "e-asst2"]);
  assert.equal(m.state.messages.length, m.state.entryIds.length, "entryIds stay parallel to messages");
});

test("a delivered prompt whose text differs from the bubble still names the bubble's row", () => {
  const m = model();
  m.sendOptimistic("read @./a.ts please");
  // The send resolves file references, so the delivered copy is not the bubble's text:
  // the row is replaced, not appended, and the id still belongs to that row's slot.
  m.end("e-user", m.user("read /abs/path/a.ts please"));
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user"], "the replaced row is addressed by the tail slot");
  assert.equal(m.state.messages.length, 1, "the delivery did not add a row");

  m.end("e-asst", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user", "e-asst"]);
});

test("a steering message the page appends is queued in row order", () => {
  const m = model();
  m.sendOptimistic("first");
  m.end("e-user", m.user("first"), { deferredContent: true });
  m.commit();
  m.end("e-asst", m.assistant(10), { deferredContent: true });
  m.commit();

  // A steering message arrives mid-run: no optimistic bubble of its own, so it is a
  // new row and its id is queued for the slot the next render opens.
  m.end("e-steer", m.user("also do this"));
  m.commit();
  m.end("e-asst2", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user", "e-asst", "e-steer", "e-asst2"]);
  assert.equal(m.state.messages.length, m.state.entryIds.length);
});

test("a row the list drops takes its id with it, and later ids are not handed to strangers", () => {
  const m = model();
  m.sendOptimistic("first");
  m.end("e-user", m.user("first"), { deferredContent: true });
  m.commit();
  m.end("e-asst", m.assistant(2000), { deferredContent: true });
  m.commit();

  // The window evicted rows (the shrink side of the alignment effect): the ids queued
  // for rows that left are dropped, never pushed onto a row that stayed.
  m.refs.pendingEntryIdsRef.current = ["e-gone"];
  m.state.messages = m.state.messages.slice(1);
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-user"], "the ids of dropped rows leave with them");
  assert.deepStrictEqual(plain(m.refs.pendingEntryIdsRef.current), [], "the queue is cleared with them");
});

test("a window replaced wholesale leaves no id to be handed to the new window's rows", () => {
  const m = model();
  m.sendOptimistic("first");
  m.end("e-user", m.user("first"), { deferredContent: true });
  m.commit();
  // An answer whose row the page appended, whose id is still in the queue (the render has
  // not run), and then the reader opened another conversation: the window is replaced whole.
  m.end("e-asst", m.assistant(2000), { deferredContent: true });
  m.replaceWindow([m.user("opened elsewhere")], ["e-other"]);
  assert.deepStrictEqual(plain(m.refs.pendingEntryIdsRef.current), [], "the ids of the replaced window are gone");

  // The new session's run streams. Its first live row must take its own entry, not the id of
  // a row this window never showed — the shifted address is what made a thinking card name a
  // user entry, 404 down the retry ladder, and print "Thinking content unavailable".
  m.end("e-new", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-other", "e-new"], "no row inherits its neighbour's entry");
});

test("a queued prompt the page never sent lands as a row while the page sits idle", () => {
  const m = model();
  // The composer queued the prompt; the server drained it into a new run. The frame that names
  // the entry can reach a page that has not marked the run active (the run began while the event
  // stream was closed). Dropping it is the report "the session took my queued prompt and the
  // conversation shows nothing until I reload".
  m.refs.agentRunningRef.current = false;
  m.end("e-queued", m.user("do this when you can"));
  m.commit();
  assert.equal(m.state.messages.length, 1, "the delivered prompt is on screen, not only after a reload");
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-queued"], "and its row is addressed by its own entry");

  // The run goes on as any other: the rows after it keep their own addresses.
  m.refs.agentRunningRef.current = true;
  m.end("e-asst", m.assistant(2000), { deferredContent: true });
  m.commit();
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-queued", "e-asst"]);
});

test("a delivered prompt the idle page already loaded from the file is not printed twice", () => {
  const m = model();
  // A reload read the window from the session file: the delivered prompt is already a row.
  m.replaceWindow([m.user("do this when you can")], ["e-queued"]);
  m.refs.agentRunningRef.current = false;
  m.end("e-queued", m.user("do this when you can"));
  m.commit();
  assert.equal(m.state.messages.length, 1, "the row the file already carries is not appended again");
  assert.deepStrictEqual(plain(m.state.entryIds), ["e-queued"], "the row keeps its own entry");
});
