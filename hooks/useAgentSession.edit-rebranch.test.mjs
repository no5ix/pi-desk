// "Edit from here" while staying on the session must drop the abandoned branch from the window.
//
// The report: edit a prompt in the open conversation, and the chat keeps showing the old reply
// beside the new one (the reader's screenshot: the superseded answer and its re-sent prompt both
// on screen); switching to another session and back shows the correct branch. The switch is the
// tell: the navigate's `loadSession` read *has* the new leaf's window, and the live-tail keep
// (`liveTailAheadOfRead`) refuses to apply it because the live window's tail row — the assistant
// reply of the branch the edit just abandoned — is missing from the read. That keep exists for a
// mid-run steer whose row the file has not reached yet; a leaf jump is the opposite case, and the
// docstring of the keep itself says a leaf jump must not go through this rule — `handleNavigate`
// is the caller that routed one straight through it.
//
// These tests drive the real `loadSession` / `handleNavigate` callback bodies the way
// useAgentSession.empty-read.test.mjs drives `loadContext`: extract by AST, transpile, run in a
// miniature environment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const { liveTailAheadOfRead, planLoadedWindowMerge } = await jiti.import('../lib/history-page-control.ts');
const { oldestRetainedEntryId, newestRetainedEntryId } = await jiti.import('../lib/chat-lazy-load.ts');
const { createLoadSequence } = await jiti.import('../lib/session-load-order.ts');
const { userMessageKey } = await jiti.import('../lib/prompt-recovery.ts');
const {
  getSessionViewSnapshot,
  setSessionViewSnapshot,
  clearSessionViewCache,
} = await jiti.import('../lib/session-view-cache.ts');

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

const loadSessionSource = callbackBody('loadSession');

const u1 = { role: 'user', content: 'hi', timestamp: 1 };
const a1 = { role: 'assistant', content: [{ type: 'text', text: 'old branch reply' }], timestamp: 2 };
const t2 = { role: 'user', content: 'older prompt', timestamp: 0 };

function sessionAnswer({ leafId, messages, entryIds, revision, oldestEntryId, hasMore }) {
  return {
    sessionId: 'session-a',
    filePath: '/tmp/session.jsonl',
    info: null,
    leafId,
    tree: [],
    treeFormat: 'summary',
    snapshotRevision: revision,
    context: {
      messages,
      entryIds,
      oldestEntryId: oldestEntryId ?? (entryIds[0] ?? null),
      hasMore: hasMore ?? false,
      branchToken: leafId ?? "empty",
      turnsBefore: 0,
      thinkingLevel: 'off',
      model: null,
    },
    stats: { totalMessages: messages.length, totalCost: 0, totalTokens: { input: 0, output: 0 } },
    totalActiveMs: 0,
  };
}

/** The hook's `loadSession` over a fake read; every window write is collected for the asserts. */
function harness(answer, live) {
  clearSessionViewCache();
  const calls = {
    setMessages: [], setEntryIds: [], setData: [], setHistoryCursor: [], setHasEarlierMessages: [], setHistoryAfterCursor: [], setHasLaterMessages: [],
    setHistorySessionId: [], resetLiveEntryIds: 0, setLoading: [], setError: [],
  };
  const env = {
    console: { error() {}, warn() {} },
    URLSearchParams,
    PANEL_READ_TIMEOUT_MS: 1000,
    fetchWithRetry: async () => ({ ok: true, status: 200 }),
    readJsonWithDeadline: async () => answer,
    fetch: async () => { throw new Error('state read not expected'); },
    loadFlightsRef: { current: new Map() },
    sessionLoadSequenceRef: { current: createLoadSequence() },
    sessionGenerationRef: { current: 1 },
    contextPageIdRef: { current: 0 },
    contextLoadIdRef: { current: 0 },
    sessionIdRef: { current: 'session-a' },
    activeLeafIdRef: { current: null },
    historyBranchTokenRef: { current: live.branchToken ?? answer.context?.branchToken ?? answer.leafId ?? "empty" },
    historyAfterCursorRef: { current: null },
    hasLaterMessagesRef: { current: false },
    messagesRef: { current: live.messages },
    entryIdsRef: { current: live.entryIds },
    historyCursorRef: { current: live.oldestEntryId ?? null },
    hasEarlierMessagesRef: { current: live.hasMore ?? false },
    // The load keeps the composer's optimistic prompt until the file carries it
    // (the hydration keep), and the delivered-copy rule reads the same ref.
    optimisticPendingMessageRef: { current: null },
    userMessageKey,
    // The Send-now merge reads a delivered user entry's plain text (the page did not mint
    // the runner's entry id); the sandbox runs the extracted handler, so it needs the reader.
    userPromptTextOf: (message) => {
      const c = message?.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.filter((b) => b?.type === 'text').map((b) => b.text).join('');
      return '';
    },
    modelSwitchPendingRef: { current: false },
    sessionToolsPinnedRef: { current: false },
    loadingOwnerRef: { current: null },
    eventConnectionRef: { current: null },
    addNoticeRef: { current: () => {} },
    composerDraftKey: null,
    opts: { chatInputRef: { current: null } },
    chatWorkspace: false,
    CONFIGURED_TOOL_PRESET: 'default',
    getPresetFromToolNames: () => 'default',
    asConcreteThinkingLevel: (level) => level,
    liveTailAheadOfRead,
    planLoadedWindowMerge,
    oldestRetainedEntryId,
    newestRetainedEntryId,
    getSessionViewSnapshot,
    setSessionViewSnapshot,
    deleteSessionViewSnapshot: () => {},
    cachedHistoryFlags: () => ({
      oldestEntryId: env.historyCursorRef.current,
      hasMore: env.hasEarlierMessagesRef.current && Boolean(env.historyCursorRef.current),
      branchToken: env.historyBranchTokenRef.current ?? 'empty',
    }),
    setLoading: (value) => calls.setLoading.push(value),
    setData: (value) => calls.setData.push(value),
    setActiveLeafId: () => {},
    dispatchHistoryRows: (action) => {
      if (action.branchToken !== undefined) env.historyBranchTokenRef.current = action.branchToken;
      if (action.type === 'page') {
        if (action.direction === 'replace') {
          // loadSession first publishes the existing row pair with the newly resolved branch
          // token. That reducer transition is metadata-only when the arrays are unchanged.
          const sameMessages = action.messages.length === env.messagesRef.current.length
            && action.messages.every((row, index) => JSON.stringify(row) === JSON.stringify(env.messagesRef.current[index]));
          const sameEntryIds = action.entryIds.length === env.entryIdsRef.current.length
            && action.entryIds.every((id, index) => id === env.entryIdsRef.current[index]);
          if (!sameMessages || !sameEntryIds) {
            calls.setMessages.push(action.messages);
            calls.setEntryIds.push(action.entryIds);
            env.messagesRef.current = action.messages;
            env.entryIdsRef.current = action.entryIds;
          }
        } else if (action.direction === 'older' && action.messages.length) {
          const messages = [...action.messages, ...env.messagesRef.current];
          const entryIds = [...action.entryIds, ...env.entryIdsRef.current];
          calls.setMessages.push(messages);
          calls.setEntryIds.push(entryIds);
          env.messagesRef.current = messages;
          env.entryIdsRef.current = entryIds;
        } else if (action.direction === 'newer' && action.messages.length) {
          const messages = [...env.messagesRef.current, ...action.messages];
          const entryIds = [...env.entryIdsRef.current, ...action.entryIds];
          calls.setMessages.push(messages);
          calls.setEntryIds.push(entryIds);
          env.messagesRef.current = messages;
          env.entryIdsRef.current = entryIds;
        }
      } else if (action.type === 'replace') {
        calls.setMessages.push(action.messages);
        calls.setEntryIds.push(action.entryIds);
        env.messagesRef.current = action.messages;
        env.entryIdsRef.current = action.entryIds;
      } else if (action.type === 'prepend') {
        const messages = [...action.messages, ...env.messagesRef.current];
        const entryIds = [...action.entryIds, ...env.entryIdsRef.current];
        calls.setMessages.push(messages);
        calls.setEntryIds.push(entryIds);
        env.messagesRef.current = messages;
        env.entryIdsRef.current = entryIds;
      } else if (action.type === 'append') {
        const messages = [...env.messagesRef.current, ...action.messages];
        const entryIds = [...env.entryIdsRef.current, ...action.entryIds];
        calls.setMessages.push(messages);
        calls.setEntryIds.push(entryIds);
        env.messagesRef.current = messages;
        env.entryIdsRef.current = entryIds;
      }
    },
    setHistorySessionId: (value) => calls.setHistorySessionId.push(value),
    setMessages: (value) => {
      const next = typeof value === 'function' ? value(env.messagesRef.current) : value;
      calls.setMessages.push(next);
      env.messagesRef.current = next;
    },
    setEntryIds: (value) => {
      const next = typeof value === 'function' ? value(env.entryIdsRef.current) : value;
      calls.setEntryIds.push(next);
      env.entryIdsRef.current = next;
    },
    resetLiveEntryIds: () => { calls.resetLiveEntryIds += 1; },
    setHistoryCursor: (value) => calls.setHistoryCursor.push(value),
    setHasEarlierMessages: (value) => calls.setHasEarlierMessages.push(value),
    setHistoryAfterCursor: (value) => calls.setHistoryAfterCursor?.push(value),
    setHasLaterMessages: (value) => calls.setHasLaterMessages?.push(value),
    setTaskPlanSeed: () => {},
    setToolPresetState: () => {},
    setCurrentModelOverride: () => {},
    setCurrentThinkingOverride: () => {},
    setError: (value) => calls.setError.push(value),
    setContextUsage: () => {},
    setLiveThinkingLevel: () => {},
    syncLiveModel: () => {},
    syncExtensionWidgetState: () => {},
    seedStreamingSnapshot: () => {},
  };
  const loadSession = new Script(loadSessionSource).runInNewContext(env);
  return {
    calls,
    run: (options) => loadSession('session-a', false, false, options),
  };
}

test('the post-navigate read replaces the window so the abandoned branch leaves the screen', async () => {
  // The state at the moment `handleNavigate` re-reads: the live window is the old branch, the
  // view cache holds it, and the leaf the navigate moved to answers a window ending at the
  // edited prompt (the old assistant reply is not on the new branch).
  setSessionViewSnapshot({
    sessionId: 'session-a',
    revision: 'rev-old-leaf',
    messages: [u1, a1],
    entryIds: ['e_U1', 'e_A1'],
    leafId: 'e_A1',
    oldestEntryId: 'e_U1',
    hasMore: false,
    summaryTree: [],
    thinkingLevel: 'off',
    model: null,
    stats: {},
    totalActiveMs: 0,
    taskPlan: null,
    loadedEntryIds: ['e_U1', 'e_A1'],
  });
  const h = harness(
    sessionAnswer({ leafId: 'e_U1', messages: [u1], entryIds: ['e_U1'], revision: 'rev-new-leaf' }),
    { messages: [u1, a1], entryIds: ['e_U1', 'e_A1'], branchToken: 'e_A1' },
  );
  await h.run({ force: true, rebranch: true });

  assert.equal(h.calls.setMessages.length, 1, 'the window is replaced');
  assert.deepEqual(h.calls.setMessages[0], [u1], 'the abandoned reply leaves the screen');
  assert.deepEqual(h.calls.setEntryIds[0], ['e_U1'], 'the addressed rows follow the new leaf');
  assert.equal(h.calls.resetLiveEntryIds, 1, 'the live entry ids queue resets with the replaced window');
  const snapshot = getSessionViewSnapshot('session-a');
  assert.ok(snapshot, 'the cache keeps a snapshot of the read window');
  assert.deepEqual(snapshot.entryIds, ['e_U1'], 'the abandoned branch is not cached as this session\'s view');
});

test('a mid-run read that lags the live tail keeps the live rows (the steer keep survives)', async () => {
  // The keep this fix must not weaken: the page carries an optimistic row the file has not
  // reached, the read predates it, and applying the read would delete the row the page earned.
  const h = harness(
    sessionAnswer({ leafId: 'e_A1', messages: [u1, a1], entryIds: ['e_U1', 'e_A1'], revision: 'rev-new-tail' }),
    { messages: [u1, a1, { role: 'user', content: 'steer', timestamp: 3 }], entryIds: ['e_U1', 'e_A1', ''] },
  );
  await h.run({ force: true });

  assert.deepEqual(h.calls.setMessages, [], 'the live rows the file has not reached survive');
  assert.deepEqual(h.calls.setEntryIds, [], 'their slots survive');
  assert.equal(h.calls.resetLiveEntryIds, 0, 'the queue of the rows on screen is untouched');
});

test('the rebranch read keeps the head the reader paged in above the branch point', async () => {
  // The fresh window's floor sits inside the loaded window: the rows above it are shared trunk,
  // and only the tail — the abandoned branch — is swapped out.
  setSessionViewSnapshot({
    sessionId: 'session-a',
    revision: 'rev-old-leaf',
    messages: [{ role: 'user', content: 'r', timestamp: -1 }, t2, u1, a1],
    entryIds: ['e_R', 'e_T2', 'e_U1', 'e_A1'],
    leafId: 'e_A1',
    oldestEntryId: 'e_R',
    hasMore: false,
    summaryTree: [],
    thinkingLevel: 'off',
    model: null,
    stats: {},
    totalActiveMs: 0,
    taskPlan: null,
    loadedEntryIds: ['e_R', 'e_T2', 'e_U1', 'e_A1'],
  });
  const h = harness(
    sessionAnswer({ leafId: 'e_U1', messages: [t2, u1], entryIds: ['e_T2', 'e_U1'], revision: 'rev-new-leaf', oldestEntryId: 'e_T2' }),
    {
      messages: [{ role: 'user', content: 'r', timestamp: -1 }, t2, u1, a1],
      entryIds: ['e_R', 'e_T2', 'e_U1', 'e_A1'],
      branchToken: 'e_A1',
    },
  );
  await h.run({ force: true, rebranch: true });

  assert.equal(h.calls.setMessages.length, 1, 'the tail swap lands in one write');
  const merged = [...h.calls.setMessages[0]];
  // The merged window is built inside the vm realm, so compare plain host arrays.
  const mergedIds = [...h.calls.setEntryIds[0]];
  assert.deepEqual(mergedIds, ['e_R', 'e_T2', 'e_U1'], 'the trunk rows survive and the abandoned tail does not');
  assert.ok(!merged.includes(a1), 'the abandoned reply leaves the screen');
  const dataWindow = h.calls.setData.find((value) => value?.context?.entryIds?.length === 3);
  assert.deepEqual(JSON.parse(JSON.stringify(dataWindow?.context?.entryIds)), ['e_R', 'e_T2', 'e_U1'], 'SessionData mirrors the reducer window');
  assert.equal(dataWindow?.context?.branchToken, 'e_U1', 'the mirrored rows carry the new branch identity');
  const snapshot = getSessionViewSnapshot('session-a');
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot?.entryIds)), ['e_R', 'e_T2', 'e_U1'], 'the cache stores the same merged window');
  assert.equal(snapshot?.branchToken, 'e_U1', 'the cached window is owned by the new branch');
});

test('handleNavigate asks for a forced rebranch read of the moved leaf', async () => {
  const navigateSource = callbackBody('handleNavigate');
  const loads = [];
  const env = {
    console: { error() {}, warn() {} },
    bashRunningRef: { current: false },
    sessionIdRef: { current: 'session-a' },
    sendAgentCommand: async () => ({}),
    loadSession: async (...args) => { loads.push(args); },
    addNotice: () => {},
    errorMessage: (e) => String(e),
    t: (key) => key,
  };
  const handleNavigate = new Script(navigateSource).runInNewContext(env);
  const ok = await handleNavigate('e_U1');
  assert.equal(ok, true);
  assert.equal(loads.length, 1, 'navigate re-reads the session once');
  const [sid, showLoading, includeState, options] = loads[0];
  assert.equal(sid, 'session-a');
  assert.equal(showLoading, false, 'the navigate read is a background re-read, not a takeover screen');
  assert.equal(includeState, false);
  assert.ok(options?.force, 'the navigate read does not join an in-flight read of the old leaf');
  assert.ok(options?.rebranch, 'the read applies as the new leaf\'s truth instead of keeping the abandoned tail');
});
