// End-to-end loop over the real edit-from-hire handlers: navigate -> send -> run events ->
// agent_end read, twice, plus the background-task wake, against a mini session-file server with
// real leaf semantics. The window after every step must contain only rows on the leaf path —
// the report: after the SECOND "Edit from here", and after the run that starts a background
// task, the open chat shows the abandoned branch again; a session switch away and back fixes it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const { isLaggingLiveBranchRead, liveTailAheadOfRead, planLoadedWindowMerge } = await jiti.import('../lib/history-page-control.ts');
const { oldestRetainedEntryId, newestRetainedEntryId } = await jiti.import('../lib/chat-lazy-load.ts');
const { createLoadSequence } = await jiti.import('../lib/session-load-order.ts');
const { userMessageKey } = await jiti.import('../lib/prompt-recovery.ts');
const { getSessionViewSnapshot, setSessionViewSnapshot, clearSessionViewCache } = await jiti.import('../lib/session-view-cache.ts');

const source = ts.createSourceFile(
  'useAgentSession.ts',
  readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
function callbackSource(name) {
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

// The mini session file: entries with parent links, a leaf, append order.
function createServerModel() {
  const entries = [];
  let leaf = null;
  const append = (id, parentId, message) => { entries.push({ id, parentId, message }); leaf = id; };
  // pi's file carries `system` entries (the branch point "Edit from here" moves the leaf to);
  // the server's context list excludes them, so the path to an anchor answers **zero rows**.
  const appendSystem = (id, parentId) => { entries.push({ id, parentId, system: true }); leaf = id; };
  const pathTo = (id) => {
    const byId = new Map(entries.map((e) => [e.id, e]));
    const out = [];
    let cur = id;
    while (cur) { const e = byId.get(cur); if (!e) break; out.unshift(e); cur = e.parentId; }
    return out;
  };
  const revision = () => createHash('sha1').update(JSON.stringify({
    n: entries.length,
    latest: entries.length ? entries[entries.length - 1].id : null,
    leaf,
  })).digest('base64url').slice(0, 22);
  return {
    entries,
    appendSystem,
    get leaf() { return leaf; },
    setLeaf: (id) => { leaf = id; },
    append,
    answer: () => {
      const path = pathTo(leaf).filter((e) => !e.system);
      return {
        sessionId: 'session-a',
        filePath: '/tmp/s.jsonl',
        info: null,
        leafId: leaf,
        tree: [],
        treeFormat: 'summary',
        snapshotRevision: revision(),
        context: {
          messages: path.map((e) => e.message),
          entryIds: path.map((e) => e.id),
          oldestEntryId: path.length ? path[0].id : null,
          hasMore: false,
          turnsBefore: 0,
          thinkingLevel: 'off',
          model: null,
        },
        stats: { totalMessages: path.length, totalCost: 0, totalTokens: { input: 0, output: 0 } },
        totalActiveMs: 0,
      };
    },
  };
}

function buildEnv() {
  clearSessionViewCache();
  const server = createServerModel();
  const user = (text) => ({ role: 'user', content: text, timestamp: Date.now() });
  const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() });
  const env = {
    console: { error: () => {}, warn: () => {}, log: (...a) => process._rawDebug('VM:', ...a) },
    URLSearchParams, Date, Math, JSON,
    PANEL_READ_TIMEOUT_MS: 1000, STOP_REQUEST_TIMEOUT_MS: 1000,
    fetchWithRetry: async () => ({ ok: true, status: 200 }),
    readJsonWithDeadline: async () => server.answer(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    sendAgentCommand: async (_sid, body) => {
      if (body.type === 'navigate_tree') { server.setLeaf(body.targetId); return {}; }
      return {};
    },
    loadFlightsRef: { current: new Map() },
    sessionLoadSequenceRef: { current: createLoadSequence() },
    invalidatedReadTicketRef: { current: 0 },
    sessionGenerationRef: { current: 1 },
    contextPageIdRef: { current: 0 },
    contextLoadIdRef: { current: 0 },
    sessionIdRef: { current: 'session-a' },
    activeLeafIdRef: { current: null },
    historyBranchTokenRef: { current: null },
    historyAfterCursorRef: { current: null },
    hasLaterMessagesRef: { current: false },
    sessionHookMountedRef: { current: true },
    messagesRef: { current: [] },
    entryIdsRef: { current: [] },
    pendingEntryIdsRef: { current: [] },
    historyCursorRef: { current: null },
    hasEarlierMessagesRef: { current: false },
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
    isLaggingLiveBranchRead,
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
    setLoading: () => {},
    setData: (v) => { env.lastData = typeof v === 'function' ? v(env.lastData) : v; },
    setActiveLeafId: (leafId) => { env.activeLeafIdRef.current = leafId; },
    dispatchHistoryRows: (action) => {
      if (action.type === 'page') {
        if (action.direction === 'replace') { env.messagesRef.current = action.messages; env.entryIdsRef.current = action.entryIds; }
        else if (action.direction === 'older' && action.messages.length) { env.messagesRef.current = [...action.messages, ...env.messagesRef.current]; env.entryIdsRef.current = [...action.entryIds, ...env.entryIdsRef.current]; }
        else if (action.direction === 'newer' && action.messages.length) { env.messagesRef.current = [...env.messagesRef.current, ...action.messages]; env.entryIdsRef.current = [...env.entryIdsRef.current, ...action.entryIds]; }
        if (Object.hasOwn(action, 'olderCursor')) env.historyCursorRef.current = action.olderCursor;
        if (Object.hasOwn(action, 'hasOlder')) env.hasEarlierMessagesRef.current = action.hasOlder;
        if (Object.hasOwn(action, 'newerCursor')) env.historyAfterCursorRef.current = action.newerCursor;
        if (Object.hasOwn(action, 'hasNewer')) env.hasLaterMessagesRef.current = action.hasNewer;
        if (Object.hasOwn(action, 'branchToken')) env.historyBranchTokenRef.current = action.branchToken;
      } else if (action.type === 'advance-branch') { env.historyBranchTokenRef.current = action.branchToken; }
      else if (action.type === 'replace') { env.messagesRef.current = action.messages; env.entryIdsRef.current = action.entryIds; }
      else if (action.type === 'prepend') { env.messagesRef.current = [...action.messages, ...env.messagesRef.current]; env.entryIdsRef.current = [...action.entryIds, ...env.entryIdsRef.current]; }
      else if (action.type === 'append') { env.messagesRef.current = [...env.messagesRef.current, ...action.messages]; env.entryIdsRef.current = [...env.entryIdsRef.current, ...action.entryIds]; }
    },
    setHistorySessionId: () => {},
    setMessages: (v) => { env.messagesRef.current = typeof v === 'function' ? v(env.messagesRef.current) : v; },
    setEntryIds: (v) => { env.entryIdsRef.current = typeof v === 'function' ? v(env.entryIdsRef.current) : v; },
    resetLiveEntryIds: () => { env.pendingEntryIdsRef.current = []; },
    setHistoryCursor: (v) => { env.historyCursorRef.current = typeof v === 'function' ? v(env.historyCursorRef.current) : v; },
    setHasEarlierMessages: (v) => { env.hasEarlierMessagesRef.current = typeof v === 'function' ? v(env.hasEarlierMessagesRef.current) : v; },
    setHistoryAfterCursor: (v) => { env.historyAfterCursorRef.current = typeof v === 'function' ? v(env.historyAfterCursorRef.current) : v; },
    setHasLaterMessages: (v) => { env.hasLaterMessagesRef.current = typeof v === 'function' ? v(env.hasLaterMessagesRef.current) : v; },
    setTaskPlanSeed: () => {},
    setToolPresetState: () => {},
    setCurrentModelOverride: () => {},
    setCurrentThinkingOverride: () => {},
    setError: () => {},
    setContextUsage: () => {},
    setLiveThinkingLevel: () => {},
    syncLiveModel: () => {},
    syncExtensionWidgetState: () => {},
    seedStreamingSnapshot: () => {},
    setQueuedMessages: () => {},
    pendingEntryIdsRef: { current: [] },
  };
  return { env, server, user, assistant };
}

const loadSessionFn = (env) => new Script(callbackSource('loadSession')).runInNewContext(env);
const navigateFn = (env) => {
  env.bashRunningRef = { current: false };
  env.addNotice = () => {};
  env.errorMessage = (e) => String(e);
  env.t = (k) => k;
  return new Script(callbackSource('handleNavigate')).runInNewContext(env);
};

// A run's live tail as the event stream leaves it: the optimistic prompt row addressed by the
// delivered copy, the assistant row addressed at message_end.
function settleRun(env, server, promptText, replyText) {
  const n = server.entries.length + 1;
  const uId = `u${n}`; const aId = `a${n}`;
  const leaf = server.leaf;
  server.append(uId, leaf, { role: 'user', content: promptText, timestamp: Date.now() });
  server.append(aId, uId, { role: 'assistant', content: [{ type: 'text', text: replyText }], timestamp: Date.now() });
  env.messagesRef.current = [...env.messagesRef.current,
    { role: 'user', content: promptText, timestamp: Date.now() },
    { role: 'assistant', content: [{ type: 'text', text: replyText }], timestamp: Date.now() }];
  env.entryIdsRef.current = [...env.entryIdsRef.current, uId, aId];
}

test('the navigate read wins the ticket race with the settle burst (second Edit from here)', async () => {
  const { env, server } = buildEnv();
  server.append('u1', null, { role: 'user', content: 'hi', timestamp: 1 });
  server.append('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: 'OLD REPLY' }], timestamp: 2 });
  const loadSession = loadSessionFn(env);
  env.loadSession = loadSession;
  const handleNavigate = navigateFn(env);
  await loadSession('session-a', true, false, { force: true });

  // Edit #1 lands: the window is the branch of run 1.
  assert.equal(await handleNavigate('u1'), true);
  settleRun(env, server, 'hi', 'REPLY 1');
  await loadSession('session-a', false, false);
  assert.deepEqual([...env.entryIdsRef.current], ['u1', 'u3', 'a3']);

  // Edit #2: the navigate read is in flight, and the run-1 settle burst starts a read of its
  // own **after** it (newer ticket) answering the **old** leaf (a2). The navigate response is
  // the slow one, so the burst read settles first.
  server.setLeaf('u1');
  const navAnswer = server.answer(); // leaf u1 - the navigate's window
  server.setLeaf('a3');
  const burstAnswer = server.answer(); // leaf a3 - the abandoned branch's tail
  server.setLeaf('u1');
  const gates = [];
  const answers = [];
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const navGate = deferred(); const burstGate = deferred();
  env.readJsonWithDeadline = async () => {
    const gate = gates.shift();
    const answer = answers.shift();
    return gate.promise.then(() => answer);
  };
  gates.push(navGate, burstGate);
  answers.push(navAnswer, burstAnswer);
  const pNav = handleNavigate('u1');
  await new Promise((r) => setTimeout(r, 0));
  const pBurst = loadSession('session-a', false, true); // the settle-burst read
  await new Promise((r) => setTimeout(r, 0));
  burstGate.resolve(undefined);
  await pBurst;
  navGate.resolve(undefined);
  const navOk = await pNav;

  assert.equal(navOk, true, 'the navigate reports success');
  // Whichever order the two responses land in, the navigate's window is the last word: it
  // claims the newest position on return, so a burst read of the old leaf is the one refused
  // (resolving after it) and the navigate's window lands (resolving behind it).
  assert.ok(!env.entryIdsRef.current.includes('a3'),
    `the abandoned branch survives the navigate race: ${env.entryIdsRef.current}`);

  // Run 2 appends children of u1; at its agent_end read the live tail rows are not yet
  // addressed (the alignment effect runs after), exactly the frame the report is filed on.
  const live = [...env.entryIdsRef.current, 'u4', 'a4'];
  settleRun(env, server, 'hi2', 'REPLY 2');
  env.entryIdsRef.current = [...live.slice(0, -2), '', ''];
  await loadSession('session-a', false, false);
  assert.ok(!env.entryIdsRef.current.includes('a3'),
    `the abandoned branch is back after the background-task-style run: ${env.entryIdsRef.current}`);
});

test('the loop: two edits and a run keep only leaf-path rows on screen', async () => {
  const { env, server } = buildEnv();
  // Opening: model_change/user/assistant rows land via the mount read.
  server.append('u1', null, { role: 'user', content: 'hi', timestamp: 1 });
  server.append('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: 'OLD REPLY' }], timestamp: 2 });
  const loadSession = loadSessionFn(env);
  env.loadSession = loadSession;
  const handleNavigate = navigateFn(env);
  await loadSession('session-a', true, false, { force: true });
  assert.deepEqual([...env.entryIdsRef.current], ['u1', 'a1']);

  // Edit #1 on u1: navigate + send + run + agent_end read.
  assert.equal(await handleNavigate('u1'), true);
  settleRun(env, server, 'hi', 'REPLY 1');
  await loadSession('session-a', false, false);
  const after1 = [...env.entryIdsRef.current];
  assert.ok(!after1.includes('a1'), `the first edit leaves the abandoned reply on screen: ${after1}`);

  // Edit #2 on u1 (the state right after run 1, no switch): the report says the abandoned
  // branch is on screen again after this one.
  assert.equal(await handleNavigate('u1'), true);
  const afterNavigate2 = [...env.entryIdsRef.current];
  assert.ok(!afterNavigate2.includes('a1') && !afterNavigate2.includes('a2'),
    `the second edit's navigate read left the abandoned branch on screen: ${afterNavigate2}`);
  settleRun(env, server, 'hi', 'REPLY 2');
  await loadSession('session-a', false, false);
  const after2 = [...env.entryIdsRef.current];
  assert.ok(!after2.includes('a1') && !after2.includes('a2'),
    `the second edit shows the abandoned branch: ${after2}`);
});

test('the branch point is the system anchor of the prompt: the rebranch read empties the window and the run lands clean', async () => {
  // Measured live: navigating to the anchor answers `{ messages: [], entryIds: [] }`, the
  // empty-read guard kept the abandoned window, and the settle read merged that abandoned
  // prefix onto the new run - the old prompt, its reply and its background-task notice stayed
  // on screen for the rest of the visit. A rebranch read's empty window is the leaf's truth.
  const { env, server, user, assistant } = buildEnv();
  server.appendSystem('sys0', null);
  server.append('u1', 'sys0', user('hi'));
  server.append('a1', 'u1', assistant('OLD REPLY'));
  const loadSession = loadSessionFn(env);
  env.loadSession = loadSession;
  const handleNavigate = navigateFn(env);
  await loadSession('session-a', true, false, { force: true });
  assert.deepEqual([...env.entryIdsRef.current], ['u1', 'a1']);

  assert.equal(await handleNavigate('sys0'), true);
  assert.deepEqual([...env.entryIdsRef.current], [], 'the anchor leaf empties the window');

  settleRun(env, server, 'hi', 'REPLY 2'); // the run's pair is parented to the anchor
  await loadSession('session-a', false, false);
  const ids = [...env.entryIdsRef.current];
  assert.equal(ids.length, 2, `only the run's pair remains: ${ids}`);
  assert.ok(!ids.includes('u1') && !ids.includes('a1'),
    `the abandoned branch stays out of the window: ${ids}`);
});
