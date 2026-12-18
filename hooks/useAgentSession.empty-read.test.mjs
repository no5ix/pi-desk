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
function harness(answer) {
  const calls = {
    setMessages: [], setEntryIds: [], setHistoryCursor: [], setHasEarlierMessages: [],
    setData: [], resetLiveEntryIds: 0, setHistorySessionId: [],
  };
  const env = {
    console: { error() {}, warn() {} },
    URLSearchParams, Error, TypeError, Promise,
    PANEL_READ_TIMEOUT_MS: 1000,
    fetchWithRetry: async () => ({ ok: true }),
    readJsonWithDeadline: async () => answer,
    hasEarlierAfterPrepend: (loadedCount, hasMore) => hasMore,
    estimatePayloadBytes: { current: () => 10 },
    isNearBottomRef: { current: true },
    sessionHookMountedRef: { current: true },
    sessionIdRef: { current: 'session-a' },
    sessionGenerationRef: { current: 1 },
    contextPageIdRef: { current: 0 },
    contextLoadIdRef: { current: 0 },
    messagesRef: { current: [{ role: 'user' }, { role: 'assistant' }] },
    historyCursorRef: { current: 'row-100' },
    setMessages: (value) => calls.setMessages.push(value),
    setEntryIds: (value) => calls.setEntryIds.push(value),
    setHistoryCursor: (value) => calls.setHistoryCursor.push(value),
    setHasEarlierMessages: (value) => calls.setHasEarlierMessages.push(value),
    setData: (value) => calls.setData.push(value),
    setHistorySessionId: (value) => calls.setHistorySessionId.push(value),
    resetLiveEntryIds: () => { calls.resetLiveEntryIds += 1; },
  };
  const loadContext = new Script(loadContextSource).runInNewContext(env);
  return { calls, run: (before, options) => loadContext('session-a', null, before, options) };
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
  assert.ok(result, 'a read that carries rows is a settle with progress');
  assert.equal(h.calls.setHistoryCursor[0], 'row-9', 'the window floor is the cursor');
  assert.deepEqual(h.calls.setHasEarlierMessages, [true]);
  assert.equal(h.calls.setMessages.length, 1, 'the window is replaced');
  assert.equal(h.calls.resetLiveEntryIds, 1);
});

test('a page that answers no rows keeps the cursor it was asked from', async () => {
  const h = harness({ context: { ...emptyContext, hasMore: true } });
  await h.run('row-100');
  assert.equal(h.calls.setHistoryCursor[0], 'row-100', 'an empty page proves nothing about the floor');
  assert.deepEqual(h.calls.setHasEarlierMessages, [true], 'the row keeps its promise and its watermark');
});
