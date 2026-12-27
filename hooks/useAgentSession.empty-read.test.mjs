// The reads that replace the chat's window, answered by a session that has rows.
//
// Measured on `01a28610-673b-729c-9e31-7cade8f2bed4` (1,200 entries, 5 MB): the route's live
// path sends `leafId: null` when the browser named no leaf, the runtime's context view answered
// `{ messages: [], oldestEntryId: null, hasMore: false }`, and the page wrote that answer as if
// it were the file's word: the rows on screen went away, the paging cursor went to null, and the
// "Load earlier messages" row stopped rendering — the reader's report "scrolling up loads
// nothing, and the conversation shows nothing until I reload", with 204 real rows of history
// behind the top of the screen (the server answered them for `?before=39950db6`).
//
// These tests drive the real `loadContext` callback body, the way the composer-queue test drives
// its handlers: extract by AST, transpile, run in a miniature environment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';

const source = ts.createSourceFile(
  'useAgentSession.ts',
  readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

function callbackBody(name) {
  let node;
  const find = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) {
      node = candidate.initializer.arguments[0];
    }
    ts.forEachChild(candidate, find);
  };
  find(source);
  assert.ok(node, `${name} not found`);
  return ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
}

const loadContextSource = callbackBody('loadContext');

const emptyContext = {
  messages: [], entryIds: [], oldestEntryId: null, hasMore: false,
  turnsBefore: 0, thinkingLevel: 'off', model: null,
};

/** The hook's `loadContext` over a fake read; the calls it makes are collected for the asserts. */
function harness(answer, pageBranchToken = "branch-a", currentBranchToken = pageBranchToken, contextBranchToken = pageBranchToken) {
  const calls = {
    setMessages: [], setEntryIds: [], setHistoryCursor: [], setHasEarlierMessages: [], setHistoryAfterCursor: [], setHasLaterMessages: [],
    setData: [], resetLiveEntryIds: 0, setHistorySessionId: [], errors: [], pages: [],
  };
  let requestUrl = null;
  const env = {
    console: { error(...args) { calls.errors.push(args.map((value) => String(value)).join(" ")); }, warn() {} },
    URL, URLSearchParams, Error, TypeError, Promise,
    PANEL_READ_TIMEOUT_MS: 1000,
    fetchWithRetry: async (url) => { requestUrl = new URL(url, 'http://local'); return { ok: true }; },
    readJsonWithDeadline: async () => ({
      ...answer,
      context: { ...answer.context, branchToken: contextBranchToken },
      page: {
        sessionId: 'session-a',
        leafId: pageBranchToken,
        before: requestUrl?.searchParams.get('before') ?? null,
        after: requestUrl?.searchParams.get('after') ?? null,
        cursor: answer.context.oldestEntryId ?? null,
        nextCursor: answer.context.newestEntryId ?? null,
        hasMore: answer.context.hasMore === true,
        hasLater: answer.context.hasLater === true,
        cursorFound: true,
        branchToken: pageBranchToken,
      },
    }),
    hasEarlierAfterPrepend: (loadedCount, hasMore) => hasMore,
    estimatePayloadBytes: { current: () => 10 },
    isNearBottomRef: { current: true },
    sessionHookMountedRef: { current: true },
    sessionIdRef: { current: 'session-a' },
    sessionGenerationRef: { current: 1 },
    contextPageIdRef: { current: 0 },
    contextLoadIdRef: { current: 0 },
    activeLeafIdRef: { current: null },
    historyBranchTokenRef: { current: currentBranchToken },
    pendingEntryIdsRef: { current: [] },
    historyWindowDirectionRef: { current: 'newer' },
    historyAfterCursorRef: { current: null },
    newerBoundaryEntryIdRef: { current: null },
    hasLaterMessagesRef: { current: false },
    messagesRef: { current: [{ role: 'user' }, { role: 'assistant' }] },
    historyCursorRef: { current: 'row-100' },
    entryIdsRef: { current: ['row-100'] },
    hasEarlierMessagesRef: { current: true },
    setMessages: (value) => calls.setMessages.push(value),
    setEntryIds: (value) => calls.setEntryIds.push(value),
    dispatchHistoryRows: (action) => {
      if (action.type === 'page') {
        calls.pages.push(action);
        if (Object.hasOwn(action, 'olderCursor')) calls.setHistoryCursor.push(action.olderCursor);
        if (Object.hasOwn(action, 'hasOlder')) calls.setHasEarlierMessages.push(action.hasOlder);
        if (Object.hasOwn(action, 'newerCursor')) calls.setHistoryAfterCursor.push(action.newerCursor);
        if (Object.hasOwn(action, 'hasNewer')) calls.setHasLaterMessages.push(action.hasNewer);
        if (action.direction === 'replace') {
          calls.setMessages.push(action.messages);
          calls.setEntryIds.push(action.entryIds);
        } else if (action.direction === 'older' && action.messages.length) {
          calls.setMessages.push((previous) => [...action.messages, ...previous]);
          calls.setEntryIds.push((previous) => [...action.entryIds, ...previous]);
        } else if (action.direction === 'newer' && action.messages.length) {
          calls.setMessages.push((previous) => [...previous, ...action.messages]);
          calls.setEntryIds.push((previous) => [...previous, ...action.entryIds]);
        }
      } else if (action.type === 'replace') {
        calls.setMessages.push(action.messages);
        calls.setEntryIds.push(action.entryIds);
      } else if (action.type === 'prepend') {
        calls.setMessages.push((previous) => [...action.messages, ...previous]);
        calls.setEntryIds.push((previous) => [...action.entryIds, ...previous]);
      } else if (action.type === 'append') {
        calls.setMessages.push((previous) => [...previous, ...action.messages]);
        calls.setEntryIds.push((previous) => [...previous, ...action.entryIds]);
      }
    },
    deduplicateHistoryPageRows: (messages, ids) => ({ messages, entryIds: ids }),
    newestRetainedEntryId: (ids) => {
      for (let index = ids.length - 1; index >= 0; index -= 1) {
        if (typeof ids[index] === 'string' && ids[index]) return ids[index];
      }
      return null;
    },
    setHistoryCursor: (value) => calls.setHistoryCursor.push(value),
    setHasEarlierMessages: (value) => calls.setHasEarlierMessages.push(value),
    setHistoryAfterCursor: (value) => calls.setHistoryAfterCursor.push(value),
    setHasLaterMessages: (value) => calls.setHasLaterMessages.push(value),
    setData: (value) => calls.setData.push(value),
    setHistorySessionId: (value) => calls.setHistorySessionId.push(value),
    resetLiveEntryIds: () => { calls.resetLiveEntryIds += 1; },
  };
  const loadContext = new Script(loadContextSource).runInNewContext(env);
  return { calls, run: (before, options, after) => loadContext('session-a', null, before, { ...options, after }) };
}

test('a replacement read that answers no rows leaves the rows and the paging pair alone', async () => {
  const h = harness({ context: emptyContext });
  const result = await h.run(null);
  assert.equal(result, false, 'the settle is answered as no progress, which re-arms the reader ask');
  assert.deepEqual(h.calls.setMessages, [], 'the rows the reader is looking at survive');
  assert.deepEqual(h.calls.setEntryIds, [], 'their entry ids survive');
  assert.deepEqual(h.calls.setHistoryCursor, [], 'the cursor keeps the watermark it had');
  assert.deepEqual(h.calls.setHasEarlierMessages, [], 'the older-exists claim is not erased by nothing');
  assert.deepEqual(h.calls.setData, [], 'no wholesale context replacement');
  assert.equal(h.calls.resetLiveEntryIds, 0);
});

test('a replacement read that answers rows is written as the file word', async () => {
  const h = harness({
    context: { ...emptyContext, messages: [{ role: 'user' }], entryIds: ['row-9'], oldestEntryId: 'row-9', hasMore: true },
  });
  const result = await h.run(null);
  assert.ok(result, `a read that carries rows is a settle with progress; loader errors: ${h.calls.errors.join(" | ") || "none"}`);
  assert.equal(h.calls.setHistoryCursor[0], 'row-9', 'the window floor is the cursor');
  assert.deepEqual(h.calls.setHasEarlierMessages, [true]);
  assert.equal(h.calls.setMessages.length, 1, 'the window is replaced');
  assert.equal(h.calls.resetLiveEntryIds, 1);
  assert.equal(h.calls.pages.length, 1, 'the page and its metadata are committed in one reducer action');
  assert.equal(h.calls.pages[0].direction, 'replace');
  assert.equal(h.calls.pages[0].olderCursor, 'row-9');
  assert.equal(h.calls.pages[0].hasOlder, true);
});

test('a page with misaligned message and entry-ID arrays is rejected before rendering', async () => {
  const h = harness({
    context: {
      ...emptyContext,
      messages: [{ role: 'user' }],
      entryIds: [],
      oldestEntryId: 'row-9',
      hasMore: true,
    },
  });
  const result = await h.run(null);
  assert.equal(result, undefined);
  assert.deepEqual(h.calls.pages, []);
  assert.deepEqual(h.calls.setMessages, []);
  assert.ok(h.calls.errors.some((message) => message.includes('did not match the requested page')));
});

test('an empty older page without a forward-moving raw cursor is rejected', async () => {
  const h = harness({ context: { ...emptyContext, hasMore: true } });
  const result = await h.run('row-100');
  assert.equal(result, undefined, 'hasMore without an addressable next cursor is an invalid server response');
  assert.deepEqual(h.calls.setHistoryCursor, []);
  assert.deepEqual(h.calls.setHasEarlierMessages, []);
  assert.deepEqual(h.calls.setData, []);
});

test('an empty replacement read clears rows when the active branch has changed', async () => {
  const h = harness({ context: emptyContext }, 'branch-b', 'branch-a', 'branch-b');
  const result = await h.run(null);
  assert.ok(result, 'an empty response is authoritative for a different branch');
  assert.equal(h.calls.pages.length, 1);
  assert.equal(h.calls.pages[0].direction, 'replace');
  assert.deepEqual(h.calls.setMessages[0], [], 'rows from the abandoned branch are cleared');
  assert.equal(h.calls.pages[0].branchToken, 'branch-b');
});

test('a page whose response and context branch tokens disagree is rejected', async () => {
  const h = harness({
    context: { ...emptyContext, messages: [{ role: 'user' }], entryIds: ['row-9'], oldestEntryId: 'row-9', hasMore: true },
  }, 'branch-b', null, 'branch-a');
  const result = await h.run(null);
  assert.equal(result, undefined, 'a cursor response cannot claim a different branch from its context');
  assert.deepEqual(h.calls.pages, []);
  assert.deepEqual(h.calls.setMessages, []);
  assert.ok(h.calls.errors.some((message) => message.includes('did not match the requested page')));
});

test('a hidden-only older page advances its raw cursor without replacing visible rows', async () => {
  const h = harness({
    context: { ...emptyContext, oldestEntryId: 'row-50', hasMore: true },
  });
  const result = await h.run('row-100');
  assert.equal(result.oldestEntryId, 'row-50', "the server's raw cursor is returned as progress");
  assert.deepEqual(h.calls.setHistoryCursor, ['row-50']);
  assert.deepEqual(h.calls.setHasEarlierMessages, [true]);
  assert.deepEqual(h.calls.setMessages, [], 'no visible rows are fabricated');
  assert.equal(h.calls.setData.length, 1, 'the authoritative raw cursor is mirrored into the context snapshot');
  assert.equal(h.calls.pages.length, 1);
  assert.equal(h.calls.pages[0].direction, 'older');
  assert.equal(h.calls.pages[0].olderCursor, 'row-50');
  assert.equal(h.calls.pages[0].hasOlder, true);
});

test('a hidden-only newer page advances its forward cursor without duplicating rows', async () => {
  const h = harness({
    context: { ...emptyContext, newestEntryId: 'row-200', hasLater: true },
  });
  const result = await h.run(null, undefined, 'row-100');
  assert.equal(result.newestEntryId, 'row-200');
  assert.deepEqual(h.calls.setHistoryAfterCursor, ['row-200']);
  assert.deepEqual(h.calls.setHasLaterMessages, [true]);
  assert.deepEqual(h.calls.setMessages, []);
  assert.equal(h.calls.setData.length, 1, 'the forward cursor and hasLater flag are mirrored into the context snapshot');
  assert.equal(h.calls.pages.length, 1);
  assert.equal(h.calls.pages[0].direction, 'newer');
  assert.equal(h.calls.pages[0].newerCursor, 'row-200');
  assert.equal(h.calls.pages[0].hasNewer, true);
});

test('an empty older page that claims more without moving its cursor is rejected', async () => {
  const h = harness({
    context: { ...emptyContext, oldestEntryId: 'row-100', hasMore: true },
  });
  const result = await h.run('row-100');
  assert.equal(result, undefined, 'the inconsistent page is treated as a failed read, not end-of-history');
  assert.deepEqual(h.calls.setHistoryCursor, []);
  assert.deepEqual(h.calls.setHasEarlierMessages, []);
  assert.deepEqual(h.calls.setData, []);
});

test('an empty terminal forward page may keep its cursor and close the newer edge', async () => {
  const h = harness({
    context: { ...emptyContext, newestEntryId: 'row-100', hasLater: false },
  });
  const result = await h.run(null, {}, 'row-100');
  assert.equal(result, false, 'the empty page confirms there is no later history');
  assert.equal(h.calls.pages.length, 1);
  assert.equal(h.calls.pages[0].direction, 'newer');
  assert.equal(h.calls.pages[0].newerCursor, 'row-100');
  assert.equal(h.calls.pages[0].hasNewer, false);
});

test('an empty newer page that claims more without moving its cursor is rejected', async () => {
  const h = harness({
    context: { ...emptyContext, newestEntryId: 'row-100', hasLater: true },
  });
  const result = await h.run(null, undefined, 'row-100');
  assert.equal(result, undefined, 'the inconsistent page is treated as a failed read, not a successful settle');
  assert.deepEqual(h.calls.setHistoryAfterCursor, []);
  assert.deepEqual(h.calls.setHasLaterMessages, []);
  assert.deepEqual(h.calls.setData, []);
});
